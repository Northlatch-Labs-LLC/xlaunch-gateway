// @vitest-environment jsdom
//
// Verifies:
// 1. UnifiedKeySection loads masked key metadata via /api/settings/api-key/meta
//    without triggering un-passworded /api/settings/api-key calls or false
//    "Can't reach the server" errors.
// 2. BillingSection renders per-customer transaction lists collapsed by default
//    and lazily loads + expands / collapses GET /api/billing/customers/:id/ledger.

import { beforeAll, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n/I18nProvider'
import { UnifiedKeySection } from '@/components/keys/unified-key-section'
import { BillingSection } from '@/components/keys/billing-section'

const apiCalls: string[] = []

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      apiCalls.push(path)
      if (path === '/api/settings/api-key/meta') {
        return { maskedKey: 'xlaunch-test1••••••••••••••••••••abcd', publicUrl: 'https://gateway.xlaunch.work' }
      }
      if (path === '/api/billing/settings') {
        return {
          billingEnabled: true,
          usdPerMillionTokens: 2,
          suiUsdRate: 2.5,
          paymentsEnabled: true,
          suiTreasury: null,
          suiRpc: 'https://graphql.mainnet.sui.io/graphql',
          evmChain: 'base',
          evmTreasury: null,
          evmRpc: 'https://mainnet.base.org',
          evmUsdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
          ethereumRpc: null,
          ethereumUsdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
          nowpaymentsEnabled: true,
          nowpaymentsSandbox: true,
          nowpaymentsMinUsd: 5,
          nowpaymentsMaxUsd: 10000,
          nowpaymentsApiKeySet: true,
          nowpaymentsIpnSecretSet: true,
        }
      }
      if (path === '/api/billing/customers') {
        return [
          {
            id: 42,
            email: 'alice@example.com',
            balanceMicros: 25_000_000,
            disabled: false,
            keyCount: 1,
            walletCount: 1,
            createdAt: '2026-12-05 10:00:00',
          },
        ]
      }
      if (path === '/api/billing/payments') return []
      if (path === '/api/billing/customers/42/ledger') {
        return {
          balanceMicros: 25_000_000,
          entries: [
            {
              id: 101,
              kind: 'credit',
              usdMicros: 25_000_000,
              reason: 'NOWPayments USDCBASE',
              inputTokens: 0,
              outputTokens: 0,
              createdAt: '2026-12-05 12:00:00',
            },
          ],
        }
      }
      return {}
    }),
  }
})

let root: Root | null = null

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as { __SERVER_PORT__?: number }).__SERVER_PORT__ = 3001
  document.body.innerHTML = ''
  root = createRoot(document.body)
})

async function flushUi() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise(r => setTimeout(r, 15))
    })
  }
}

describe('UnifiedKeySection and collapsible BillingSection', () => {
  it('loads masked unified key metadata cleanly without false server-unreachable banner', async () => {
    apiCalls.length = 0
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider initialLocale="en">
            <UnifiedKeySection />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flushUi()

    const text = document.body.textContent ?? ''
    expect(apiCalls).toContain('/api/settings/api-key/meta')
    expect(apiCalls).not.toContain('/api/settings/api-key')
    expect(text).toContain('xlaunch-test1')
    expect(text).not.toContain("Can't reach the server")
  })

  it('keeps customer transaction ledger collapsed by default and toggles expand/collapse on click', async () => {
    apiCalls.length = 0
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider initialLocale="en">
            <BillingSection />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flushUi()

    expect(apiCalls).not.toContain('/api/billing/customers/42/ledger')
    expect(document.body.textContent).not.toContain('NOWPayments USDCBASE')

    const toggle = Array.from(document.querySelectorAll('button')).find(
      b => b.getAttribute('aria-controls') === 'customer-ledger-42',
    )
    expect(toggle).toBeDefined()
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')

    await act(async () => {
      toggle!.click()
    })
    await flushUi()

    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    expect(apiCalls).toContain('/api/billing/customers/42/ledger')
    expect(document.body.textContent).toContain('NOWPayments USDCBASE')

    // Collapse back down.
    await act(async () => {
      toggle!.click()
    })
    await flushUi()
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.textContent).not.toContain('NOWPayments USDCBASE')
  })
})
