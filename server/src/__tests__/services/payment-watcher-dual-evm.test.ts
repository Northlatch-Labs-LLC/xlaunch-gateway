// Verifies Audit Hole B1: simultaneous Base + Ethereum USDC payment watching
// under `evmChain: 'both'` with isolated block cursors and error isolation.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb, getSetting, setSetting } from '../../db/index.js';
import { pollPayments, setPaymentConfig } from '../../services/payment-watcher.js';

const TREASURY = '0xeb67af9e11c581690b056b278538e7aecc655017';
const SENDER_BASE = '0x1111111111111111111111111111111111111111';
const SENDER_ETH = '0x2222222222222222222222222222222222222222';
const BASE_RPC = 'https://base-rpc.test';
const ETH_RPC = 'https://eth-rpc.test';

function padTopic(addr: string): string {
  return `0x000000000000000000000000${addr.replace(/^0x/, '').toLowerCase()}`;
}

function amountWord(micros: bigint): string {
  return `0x${micros.toString(16).padStart(64, '0')}`;
}

beforeEach(() => {
  initDb(':memory:');
  setSetting('payments_watcher_enabled', 'true');
  setPaymentConfig({
    evmChain: 'both',
    evmTreasury: TREASURY,
    evmRpc: BASE_RPC,
    ethereumRpc: ETH_RPC,
  });

  getDb().prepare('INSERT INTO customers (email, password_hash) VALUES (?, ?)')
    .run('dual-evm@example.com', 'x');
  getDb().prepare('INSERT INTO customer_wallets (customer_id, chain, address) VALUES (?, ?, ?)')
    .run(1, 'base', SENDER_BASE);
  getDb().prepare('INSERT INTO customer_wallets (customer_id, chain, address) VALUES (?, ?, ?)')
    .run(1, 'ethereum', SENDER_ETH);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('payment watcher: dual Base + Ethereum USDC', () => {
  it('polls both Base and Ethereum in one pass and maintains separate cursors', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };

      if (url === BASE_RPC) {
        if (body.method === 'eth_blockNumber') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x3e8' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: [{
            transactionHash: '0xbase_tx_1',
            topics: ['0xddf252ad', padTopic(SENDER_BASE), padTopic(TREASURY)],
            data: amountWord(12_000_000n),
          }],
        }), { status: 200 });
      }

      if (url === ETH_RPC) {
        if (body.method === 'eth_blockNumber') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x7d0' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: [{
            transactionHash: '0xeth_tx_1',
            topics: ['0xddf252ad', padTopic(SENDER_ETH), padTopic(TREASURY)],
            data: amountWord(8_500_000n),
          }],
        }), { status: 200 });
      }

      return new Response('{}', { status: 404 });
    }));

    const counts = await pollPayments();
    expect(counts.base).toBe(1);
    expect(counts.ethereum).toBe(1);
    expect(counts.evm).toBe(2);

    // Separate block cursors stored without colliding.
    expect(getSetting('payments_evm_cursor_block')).toBe('1000');
    expect(getSetting('payments_ethereum_cursor_block')).toBe('2000');

    const row = getDb().prepare('SELECT balance_micros FROM customers WHERE id = 1').get() as { balance_micros: number };
    expect(row.balance_micros).toBe(20_500_000);
  });

  it('continues crediting Base transfers when Ethereum RPC fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };

      if (url === ETH_RPC) {
        return new Response('rate limited', { status: 429 });
      }
      if (body.method === 'eth_blockNumber') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x100' }), { status: 200 });
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: [{
          transactionHash: '0xbase_only_tx',
          topics: ['0xddf252ad', padTopic(SENDER_BASE), padTopic(TREASURY)],
          data: amountWord(5_000_000n),
        }],
      }), { status: 200 });
    }));

    const counts = await pollPayments();
    expect(counts.base).toBe(1);
    expect(counts.ethereum).toBe(0);
    expect(counts.evm).toBe(1);
    expect(getSetting('payments_evm_cursor_block')).toBe('256');
    expect(getSetting('payments_ethereum_cursor_block')).toBeUndefined();
  });

  it('recovers from non-archive 403 on stale public Base cursor by advancing near head', async () => {
    setPaymentConfig({
      evmChain: 'base',
      evmTreasury: TREASURY,
      evmRpc: 'https://mainnet.base.org',
    });
    setSetting('payments_evm_cursor_block', '500000');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        method?: string;
        params?: Array<{ fromBlock?: string; toBlock?: string }>;
      };

      expect(url).toBe('https://base-rpc.publicnode.com');
      if (body.method === 'eth_blockNumber') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x927c0' }), { status: 200 }); // 600_000
      }
      const fromHex = body.params?.[0]?.fromBlock ?? '0x0';
      if (BigInt(fromHex) < 595_000n) {
        return new Response('{"jsonrpc":"2.0","error":{"code":-32602,"message":"Archive requests require a personal token"}}', { status: 403 });
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: [{
          transactionHash: '0xbase_recovered_tx',
          topics: ['0xddf252ad', padTopic(SENDER_BASE), padTopic(TREASURY)],
          data: amountWord(7_000_000n),
        }],
      }), { status: 200 });
    }));

    const counts = await pollPayments();
    expect(counts.base).toBe(1);
    expect(getSetting('payments_evm_cursor_block')).toBe('600000');
  });
});
