// @vitest-environment jsdom
//
// Verifies the signed-in Customer Portal renders the NOWPayments checkout panel,
// Sandbox test mode indicator, and triggers POST /checkout + /simulate cleanly.
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from '@/i18n/I18nProvider'
import PortalPage from '@/pages/PortalPage'

const calls: Array<{ url: string; method?: string }> = []
let balanceMicros = 0

vi.mock('@/lib/customer-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/customer-api')>()
  return {
    ...actual,
    getCustomerToken: () => 'test-customer-token',
    customerFetch: vi.fn(async (path: string, init?: RequestInit) => {
      calls.push({ url: path, method: init?.method })
      if (path === '/me') {
        return {
          email: 'buyer@example.com',
          emailVerified: true,
          balanceMicros,
          billingEnabled: true,
          usdPerMillionTokens: 2,
          treasury: { sui: null, evmChain: 'base', evm: null },
          nowpayments: { enabled: true, sandbox: true, apiConfigured: false, minUsd: 5, maxUsd: 10000 },
        }
      }
      if (path === '/wallets') return []
      if (path === '/keys') return []
      if (path === '/harness-access' && !init?.method) {
        return [{ id: 7, createdAt: '2026-12-05T10:00:00Z', expiresAt: '2026-12-06T10:00:00Z' }]
      }
      if (path === '/harness-access' && init?.method === 'POST') {
        return { token: 'hl_test_token', expiresAt: '2026-12-06T10:00:00Z', url: 'https://harness.test/auth/access/hl_test_token' }
      }
      if (path === '/invoices') return []
      if (path === '/ledger') return { balanceMicros, entries: [] }
      if (path === '/checkout') {
        return {
          id: 1,
          orderId: 'xlg_testorder1',
          invoiceId: 'sandbox_xlg_testorder1',
          amountCents: 2500,
          usdMicros: 25_000_000,
          payCurrency: null,
          sandbox: true,
          status: 'pending',
          invoiceUrl: 'https://gateway.test/portal?sandbox_order=xlg_testorder1',
          paymentId: null,
          createdAt: '2026-12-05',
        }
      }
      if (path === '/checkout/xlg_testorder1/simulate') {
        balanceMicros = 25_000_000
        return {
          applied: true,
          balanceMicros,
          invoice: {
            id: 1,
            orderId: 'xlg_testorder1',
            invoiceId: 'sandbox_xlg_testorder1',
            amountCents: 2500,
            usdMicros: 25_000_000,
            payCurrency: 'USDCBASE',
            sandbox: true,
            status: 'finished',
            invoiceUrl: 'https://gateway.test/portal?sandbox_order=xlg_testorder1',
            paymentId: 'sandbox_xlg_testorder1',
            createdAt: '2026-12-05',
          },
        }
      }
      return {}
    }),
  }
})

let root: Root | null = null

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  document.body.innerHTML = ''
  root = createRoot(document.body)
})

describe('signed-in Portal NOWPayments & Sandbox flow', () => {
  it('renders NOWPayments sandbox controls and settles simulated test payment', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider initialLocale="en">
            <MemoryRouter initialEntries={['/portal']}>
              <PortalPage />
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      )
    })

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
    })

    const text = document.body.textContent ?? ''
    expect(text).toContain('SANDBOX TEST MODE')
    expect(text).toContain('Continue to NOWPayments Checkout')
    expect(text).toContain('Simulate Instant Test Payment')
    expect(text).toContain('Hosted Xlaunch Harness')
    expect(text).toContain('Session #7')

    const simBtn = Array.from(document.querySelectorAll('button')).find(
      b => b.textContent?.includes('Simulate Instant Test Payment'),
    )
    expect(simBtn).toBeDefined()

    await act(async () => {
      simBtn!.click()
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    expect(calls.some(c => c.url === '/checkout' && c.method === 'POST')).toBe(true)
    expect(calls.some(c => c.url === '/checkout/xlg_testorder1/simulate' && c.method === 'POST')).toBe(true)
  })
})
