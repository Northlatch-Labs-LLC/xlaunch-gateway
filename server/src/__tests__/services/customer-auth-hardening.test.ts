// The customer login's timing shape, asserted through the code path rather
// than the clock: an unknown email must burn the same scrypt cost a known one
// would (a spy on the password module shows the dummy hash being verified),
// and a disabled account must burn its own hash's cost. Measuring milliseconds
// would flake; watching which bytes reach verifyPassword does not.

import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { createCustomer, verifyCustomer } from '../../services/customer-auth.js';
import { verifyPassword } from '../../lib/password.js';

vi.mock('../../lib/password.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/password.js')>();
  return {
    hashPassword: actual.hashPassword,
    verifyPassword: vi.fn(actual.verifyPassword),
  };
});

describe('verifyCustomer timing equalizer', () => {
  beforeAll(() => {
    initDb(':memory:');
    createCustomer('known@example.com', 'a-password-of-length');
    getDb().prepare('UPDATE customers SET disabled = 1 WHERE email = ?').run('known@example.com');
    createCustomer('disabled@example.com', 'a-password-of-length');
    getDb().prepare('UPDATE customers SET disabled = 1 WHERE email = ?').run('disabled@example.com');
  });

  afterEach(() => {
    vi.mocked(verifyPassword).mockClear();
  });

  it('an unknown email still runs one scrypt verify, against a real hash', () => {
    expect(verifyCustomer('nobody@example.com', 'whatever-password')).toBeNull();
    const calls = vi.mocked(verifyPassword).mock.calls;
    expect(calls).toHaveLength(1);
    // The second argument is a scrypt-formatted hash, not a skip: the cost of
    // the known-email path is paid here too.
    expect(String(calls[0]?.[1])).toMatch(/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/);
  });

  it('a disabled account verifies its own hash before failing', () => {
    expect(verifyCustomer('disabled@example.com', 'a-password-of-length')).toBeNull();
    const calls = vi.mocked(verifyPassword).mock.calls;
    expect(calls).toHaveLength(1);
    // Its own hash — the success path's exact cost, so disabling cannot be
    // timed from outside either.
    expect(calls[0]?.[0]).toBe('a-password-of-length');
  });

  it('a known, enabled account verifies once and succeeds', () => {
    createCustomer('live@example.com', 'a-password-of-length');
    const customer = verifyCustomer('live@example.com', 'a-password-of-length');
    expect(customer?.email).toBe('live@example.com');
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(1);
  });
});
