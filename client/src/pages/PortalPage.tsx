import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowUpRight,
  Braces,
  CheckCircle2,
  Coins,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FlaskConical,
  KeyRound,
  LogOut,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wallet,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmButton } from '@/components/confirm-button'
import { copyText } from '@/lib/clipboard'
import { toast } from '@/lib/toast'
import { isCustomerHost } from '@/lib/host'
import { isEmail } from '@/lib/validate'
import { useI18n } from '@/i18n'
import {
  clearCustomerToken,
  customerFetch,
  type CustomerApiError,
  formatUsd,
  getCustomerToken,
  setCustomerToken,
} from '@/lib/customer-api'

// The customer portal: what a person who BUYS inference sees. It shares this
// bundle with the operator dashboard but nothing else — its own session token,
// its own API prefix, and no route into /api. It sits outside AuthGate, since
// a customer must reach it without an operator login.

/** Chains a customer may register a paying wallet on. */
const CHAINS = [
  { value: 'sui', labelKey: 'portal.chainSui' },
  { value: 'base', labelKey: 'portal.chainBase' },
  { value: 'ethereum', labelKey: 'portal.chainEthereum' },
] as const

const TOPUP_PRESETS = [10, 25, 50, 100, 250] as const

const INVOICE_CURRENCIES = [
  { value: 'any', labelKey: 'portal.npCurrencyAny' },
  { value: 'usdcbase', labelKey: 'portal.npCurrencyUsdcBase' },
  { value: 'usdcerc20', labelKey: 'portal.npCurrencyUsdcEth' },
  { value: 'usdterc20', labelKey: 'portal.npCurrencyUsdtEth' },
  { value: 'usdttrc20', labelKey: 'portal.npCurrencyUsdtTrc' },
  { value: 'btc', labelKey: 'portal.npCurrencyBtc' },
  { value: 'eth', labelKey: 'portal.npCurrencyEth' },
  { value: 'sol', labelKey: 'portal.npCurrencySol' },
  { value: 'sui', labelKey: 'portal.npCurrencySui' },
] as const

// Matches the server rule (services/customer-auth.ts MIN_PASSWORD_LENGTH).
const PASSWORD_MIN = 10

// The docs link in the slim portal header; same target as the landing's.
const API_DOCS_URL = '/v1/docs'

// Thrown by signWalletChallenge when this browser has no wallet that can sign;
// the submit handler translates it, everything else surfaces server wording.
const NO_WALLET = 'no-wallet'

/** An EIP-1193 injected provider (MetaMask and friends). */
interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>
}

/** The Sui wallet standard's personal-message feature, when one is injected. */
interface SuiSignPersonalMessageFeature {
  signPersonalMessage(args: {
    message: string
    account?: { address: string }
  }): Promise<{ signature: string }>
}

/** UTF-8 bytes of the message, hex-encoded the way personal_sign takes data. */
function utf8ToHex(message: string): string {
  return `0x${Array.from(new TextEncoder().encode(message), b => b.toString(16).padStart(2, '0')).join('')}`
}

/** UTF-8 bytes of the message, base64 the way Sui wallets take a message. */
function utf8ToBase64(message: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(message)))
}

/**
 * Have the browser's injected wallet sign the wallet-ownership challenge.
 */
async function signWalletChallenge(chain: string, address: string, message: string): Promise<string> {
  const injected = window as unknown as {
    ethereum?: Eip1193Provider
    suiWallet?: { features?: Record<string, SuiSignPersonalMessageFeature> }
  }
  if (chain === 'sui') {
    const feature = injected.suiWallet?.features?.['sui:signPersonalMessage']
    if (!feature) throw new Error(NO_WALLET)
    const signed = await feature.signPersonalMessage({ message: utf8ToBase64(message), account: { address } })
    return signed.signature
  }
  if (!injected.ethereum) throw new Error(NO_WALLET)
  const signature = await injected.ethereum.request({
    method: 'personal_sign',
    params: [utf8ToHex(message), address],
  })
  return String(signature)
}

interface Account {
  email: string
  emailVerified: boolean
  balanceMicros: number
  billingEnabled: boolean
  usdPerMillionTokens: number
  treasury: { sui: string | null; evmChain: string; evm: string | null }
  nowpayments?: {
    enabled: boolean
    sandbox: boolean
    apiConfigured: boolean
    minUsd: number
    maxUsd: number
  }
}

interface WalletRow { id: number; chain: string; address: string; createdAt: string }
interface KeyRow { id: number; name: string; maskedKey: string; enabled: boolean; createdAt: string }
interface HarnessSessionRow { id: number; createdAt: string; expiresAt: string }
interface HarnessMinted { token: string; expiresAt: string; url?: string }
interface InvoiceRow {
  id: number
  orderId: string
  invoiceId: string | null
  amountCents: number
  usdMicros: number
  payCurrency: string | null
  sandbox: boolean
  status: string
  invoiceUrl: string | null
  paymentId: string | null
  createdAt: string
}
interface LedgerRow {
  id: number
  kind: 'credit' | 'debit'
  usdMicros: number
  reason: string
  inputTokens: number
  outputTokens: number
  createdAt: string
}

/** A titled card, so every panel on the page frames the same way. */
function Panel({
  title, description, badge, children,
}: { title: string; description?: string; badge?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-3xl border bg-card p-5 sm:p-6 space-y-4 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          {description && <p className="text-xs text-muted-foreground mt-0.5">{description}</p>}
        </div>
        {badge}
      </div>
      {children}
    </section>
  )
}

/** An address with a copy button, used for every treasury and wallet string. */
function AddressRow({ label, value }: { label: string; value: string }) {
  const { t } = useI18n()
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="flex items-center gap-2">
        <code className="flex-1 font-mono text-xs bg-muted px-3 py-2 rounded-lg select-all break-all">{value}</code>
        <Button
          variant="outline"
          size="sm"
          onClick={() => { void copyText(value).then(ok => { if (!ok) toast.error(t('common.copyFailed')) }) }}
        >
          <Copy className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}

/**
 * The slim product header, shown on the customer's own hostname and signed-out
 * portal views so a visitor always has context and a link back to landing/docs.
 */
function PortalHostHeader({ showHomeLink = false }: { showHomeLink?: boolean }) {
  const { t } = useI18n()
  return (
    <header className="sticky top-0 z-30 border-b bg-background/80 backdrop-blur-md">
      <div className="mx-auto flex w-full max-w-6xl items-center gap-3 px-4 py-3 sm:px-6">
        {showHomeLink ? (
          <Link to="/" className="flex items-center gap-2 transition-opacity hover:opacity-75">
            <span className="inline-block size-2.5 rounded-full bg-emerald-500" />
            <span className="text-sm font-semibold tracking-tight">Xlaunch Gateway</span>
          </Link>
        ) : (
          <span className="flex items-center gap-2">
            <span className="inline-block size-2.5 rounded-full bg-emerald-500" />
            <span className="text-sm font-semibold tracking-tight">Xlaunch Gateway</span>
          </span>
        )}
        <p className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:block">
          {t('portal.headerTagline')}
        </p>
        <a
          href={API_DOCS_URL}
          className="ms-auto inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:ms-0"
        >
          {t('landing.footer.apiDocs')}
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </a>
      </div>
    </header>
  )
}

/** Two-column conversion auth shell for signed-out portal views. */
function AuthSplitLayout({ children }: { children: React.ReactNode }) {
  const { t } = useI18n()
  return (
    <div className="min-h-screen bg-background">
      <PortalHostHeader showHomeLink={!isCustomerHost()} />
      <div className="relative mx-auto grid w-full max-w-6xl items-center gap-10 px-4 py-12 sm:px-6 lg:grid-cols-12 lg:py-20">
        <div className="hidden space-y-6 lg:col-span-6 lg:block">
          <Badge variant="outline" className="gap-1.5 rounded-full px-3 py-1 text-xs">
            <Sparkles className="size-3 text-emerald-500" aria-hidden="true" />
            {t('portal.authPitchBadge')}
          </Badge>
          <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
            {t('portal.authPitchTitle')}
          </h1>
          <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
            {t('portal.authPitchSubtitle')}
          </p>
          <ul className="space-y-4 pt-2">
            <li className="flex gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl border bg-muted/60">
                <Coins className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              </span>
              <div>
                <p className="text-sm font-medium">{t('portal.authPitchItem1Title')}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{t('portal.authPitchItem1Desc')}</p>
              </div>
            </li>
            <li className="flex gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl border bg-muted/60">
                <Braces className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              </span>
              <div>
                <p className="text-sm font-medium">{t('portal.authPitchItem2Title')}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{t('portal.authPitchItem2Desc')}</p>
              </div>
            </li>
            <li className="flex gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl border bg-muted/60">
                <ShieldCheck className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              </span>
              <div>
                <p className="text-sm font-medium">{t('portal.authPitchItem3Title')}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{t('portal.authPitchItem3Desc')}</p>
              </div>
            </li>
          </ul>
        </div>
        <div className="mx-auto w-full max-w-md lg:col-span-6">
          {children}
        </div>
      </div>
    </div>
  )
}

/** Sign-in and sign-up, shown until a customer session exists. */
function SignedOut({ onSignedIn }: { onSignedIn: () => void }) {
  const { t } = useI18n()
  const location = useLocation()
  const mode = location.pathname.endsWith('/signup') ? 'signup' : 'login'
  const modeBase = location.pathname.startsWith('/portal') ? '/portal' : ''
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [signedUpEmail, setSignedUpEmail] = useState<string | null>(null)

  const emailError = !email.trim()
    ? t('validation.required')
    : !isEmail(email)
      ? t('validation.email')
      : null
  const passwordError = !password
    ? t('validation.required')
    : mode === 'signup' && password.length < PASSWORD_MIN
      ? t('validation.passwordMin', { min: PASSWORD_MIN })
      : null

  const submit = useMutation({
    mutationFn: () => customerFetch<{ token?: string; email: string; verificationRequired?: boolean }>(`/${mode}`, {
      method: 'POST',
      body: JSON.stringify({ email: email.trim(), password }),
    }),
    meta: { silenceToast: true },
    onSuccess: (result) => {
      if (result.token) {
        setCustomerToken(result.token)
        setError(null)
        onSignedIn()
      } else {
        setSignedUpEmail(result.email)
        setError(null)
      }
    },
    onError: (err: unknown) => {
      const status = (err as CustomerApiError).status
      if (status === 401) setError(t('portal.errorInvalidCredentials'))
      else if (status === 400) setError(t('portal.errorInvalidInput'))
      else setError(err instanceof Error && err.message ? err.message : t('portal.errorUnexpected'))
    },
  })

  if (signedUpEmail !== null) {
    return (
      <AuthSplitLayout>
        <Panel title={t('portal.signupSuccessTitle')}>
          <div className="space-y-3">
            <p role="status" className="text-xs leading-relaxed text-muted-foreground">
              {t('portal.signupSuccessBody', { email: signedUpEmail })}
            </p>
            <Link to={`${modeBase}/signin`} className={`${buttonVariants()} w-full`} onClick={() => setSignedUpEmail(null)}>
              {t('portal.backToSignIn')}
            </Link>
          </div>
        </Panel>
      </AuthSplitLayout>
    )
  }

  return (
    <AuthSplitLayout>
      <Panel
        title={mode === 'login' ? t('portal.signIn') : t('portal.createAccount')}
        description={mode === 'login' ? t('portal.signInDesc') : t('portal.createAccountDesc')}
      >
        <form
          className="space-y-3.5"
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            if (emailError || passwordError) { setAttempted(true); return }
            submit.mutate()
          }}
        >
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="portal-email">{t('portal.email')}</Label>
            <Input
              id="portal-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t('portal.emailPlaceholder')}
              autoComplete="email"
              aria-invalid={attempted && !!emailError}
            />
            {attempted && <FieldError error={emailError} />}
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="portal-password">{t('portal.password')}</Label>
            <Input
              id="portal-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t('portal.passwordPlaceholder')}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              aria-invalid={attempted && !!passwordError}
            />
            {attempted && <FieldError error={passwordError} />}
          </div>
          {mode === 'signup' && (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-900 dark:text-emerald-200">
              {t('portal.starterCreditBanner')}
            </div>
          )}
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          <Button type="submit" className="cta-shimmer w-full" disabled={submit.isPending}>
            {mode === 'login' ? t('portal.signIn') : t('portal.createAccount')}
          </Button>
        </form>
        <Link
          to={mode === 'login' ? `${modeBase}/signup` : `${modeBase}/signin`}
          className={`${buttonVariants({ variant: 'outline' })} mt-3 w-full`}
          onClick={() => { setError(null); setAttempted(false) }}
        >
          {mode === 'login' ? t('portal.createAccount') : t('portal.signIn')}
        </Link>
        {mode === 'login' && (
          <Link
            to={`${modeBase}/forgot-password`}
            className="mt-3 block text-center text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {t('portal.forgotPassword')}
          </Link>
        )}
      </Panel>
    </AuthSplitLayout>
  )
}

function invoiceStatusBadge(status: string, t: (key: string) => string) {
  if (status === 'finished') {
    return <Badge className="bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30">{t('portal.npInvoiceStatusFinished')}</Badge>
  }
  if (status === 'failed' || status === 'expired') {
    return <Badge variant="destructive">{status === 'failed' ? t('portal.npInvoiceStatusFailed') : t('portal.npInvoiceStatusExpired')}</Badge>
  }
  return <Badge variant="secondary">{status === 'waiting' ? t('portal.npInvoiceStatusWaiting') : status === 'confirming' ? t('portal.npInvoiceStatusConfirming') : t('portal.npInvoiceStatusPending')}</Badge>
}

/** Everything a signed-in customer can do. */
function SignedIn({ onSignedOut }: { onSignedOut: () => void }) {
  const { t } = useI18n()
  const location = useLocation()
  const queryClient = useQueryClient()
  const [fundingTab, setFundingTab] = useState<'nowpayments' | 'wallet'>('nowpayments')
  const [amountInput, setAmountInput] = useState('25')
  const [payCurrency, setPayCurrency] = useState<string>('any')
  const [chain, setChain] = useState<string>('base')
  const [address, setAddress] = useState('')
  const [keyName, setKeyName] = useState('')
  const [newKey, setNewKey] = useState<string | null>(null)
  const [mintedHarness, setMintedHarness] = useState<HarnessMinted | null>(null)
  const [invoicesExpanded, setInvoicesExpanded] = useState(false)
  const [ledgerCollapsed, setLedgerCollapsed] = useState(false)
  const [ledgerExpanded, setLedgerExpanded] = useState(false)
  const [ledgerFilter, setLedgerFilter] = useState<'all' | 'credit' | 'debit'>('all')

  const search = new URLSearchParams(location.search)
  const checkoutParam = search.get('checkout')

  const { data: account } = useQuery<Account>({ queryKey: ['portal-me'], queryFn: () => customerFetch('/me') })
  const { data: wallets = [] } = useQuery<WalletRow[]>({ queryKey: ['portal-wallets'], queryFn: () => customerFetch('/wallets') })
  const { data: keys = [] } = useQuery<KeyRow[]>({ queryKey: ['portal-keys'], queryFn: () => customerFetch('/keys') })
  const { data: harnessSessions = [] } = useQuery<HarnessSessionRow[]>({
    queryKey: ['portal-harness-access'],
    queryFn: () => customerFetch('/harness-access'),
  })
  const { data: invoices = [] } = useQuery<InvoiceRow[]>({ queryKey: ['portal-invoices'], queryFn: () => customerFetch('/invoices') })
  const { data: ledger } = useQuery<{ balanceMicros: number; entries: LedgerRow[] }>({
    queryKey: ['portal-ledger'],
    queryFn: () => customerFetch('/ledger'),
  })

  const refresh = (qKeys: string[]) => qKeys.forEach(key => void queryClient.invalidateQueries({ queryKey: [key] }))

  const createCheckout = useMutation({
    mutationFn: async () => {
      const amountUsd = Number(amountInput)
      return customerFetch<InvoiceRow>('/checkout', {
        method: 'POST',
        body: JSON.stringify({
          amountUsd,
          ...(payCurrency !== 'any' ? { payCurrency } : {}),
        }),
      })
    },
    onSuccess: (invoice) => {
      refresh(['portal-invoices'])
      if (invoice.invoiceUrl && !invoice.invoiceUrl.includes('sandbox_order=')) {
        window.open(invoice.invoiceUrl, '_blank', 'noopener,noreferrer')
      }
    },
  })

  const simulatePayment = useMutation({
    mutationFn: async (existingOrderId?: string) => {
      let orderId = existingOrderId
      if (!orderId) {
        const created = await customerFetch<InvoiceRow>('/checkout', {
          method: 'POST',
          body: JSON.stringify({
            amountUsd: Number(amountInput) || 25,
            ...(payCurrency !== 'any' ? { payCurrency } : {}),
          }),
        })
        orderId = created.orderId
      }
      return customerFetch<{ applied: boolean; balanceMicros: number; invoice: InvoiceRow }>(
        `/checkout/${encodeURIComponent(orderId)}/simulate`,
        { method: 'POST' },
      )
    },
    onSuccess: (result) => {
      refresh(['portal-me', 'portal-ledger', 'portal-invoices'])
      toast.success(t('portal.npSimulatedSuccess', { balance: formatUsd(result.balanceMicros) }))
    },
  })

  const addWallet = useMutation({
    mutationFn: async () => {
      const challenge = await customerFetch<{ nonce: string; message: string }>('/wallets/challenge', {
        method: 'POST',
        body: JSON.stringify({ chain, address: address.trim() }),
      })
      let signature: string
      try {
        signature = await signWalletChallenge(chain, address.trim(), challenge.message)
      } catch (err) {
        if (err instanceof Error && err.message === NO_WALLET) throw new Error(t('portal.walletNoProvider'))
        throw err
      }
      return customerFetch('/wallets', {
        method: 'POST',
        body: JSON.stringify({ chain, address: address.trim(), challenge: challenge.nonce, signature }),
      })
    },
    onSuccess: () => { setAddress(''); refresh(['portal-wallets']) },
    onError: (err: unknown) => {
      toast.error(err instanceof Error && err.message ? err.message : t('portal.errorUnexpected'))
    },
  })
  const removeWallet = useMutation({
    mutationFn: (id: number) => customerFetch(`/wallets/${String(id)}`, { method: 'DELETE' }),
    onSuccess: () => refresh(['portal-wallets']),
  })
  const createKey = useMutation({
    mutationFn: () => customerFetch<{ key: string }>('/keys', { method: 'POST', body: JSON.stringify({ name: keyName.trim() }) }),
    onSuccess: (created) => { setKeyName(''); setNewKey(created.key); refresh(['portal-keys']) },
  })
  const removeKey = useMutation({
    mutationFn: (id: number) => customerFetch(`/keys/${String(id)}`, { method: 'DELETE' }),
    onSuccess: () => refresh(['portal-keys']),
  })
  const mintHarness = useMutation({
    mutationFn: () => customerFetch<HarnessMinted>('/harness-access', { method: 'POST' }),
    meta: { silenceToast: true },
    onSuccess: (created) => {
      setMintedHarness(created)
      refresh(['portal-harness-access'])
      if (created.url) window.open(created.url, '_blank', 'noopener,noreferrer')
    },
    onError: (err: unknown) => {
      const status = (err as CustomerApiError).status
      toast.error(status === 409 ? t('portal.harnessCapReached') : (err instanceof Error && err.message ? err.message : t('portal.errorUnexpected')))
    },
  })
  const revokeHarness = useMutation({
    mutationFn: (id: number) => customerFetch(`/harness-access/${String(id)}`, { method: 'DELETE' }),
    onSuccess: () => {
      refresh(['portal-harness-access'])
      toast.success(t('portal.harnessRevoked'))
    },
  })

  const resendVerification = useMutation({
    mutationFn: () => customerFetch<{ sent: boolean; reason?: string }>('/email-verification/resend', { method: 'POST' }),
    onSuccess: (result) => {
      toast.success(result.sent ? t('portal.verificationSent') : t('portal.errorUnexpected'))
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error && err.message ? err.message : t('portal.errorUnexpected'))
    },
  })

  const signOut = (): void => {
    void customerFetch('/logout', { method: 'POST' }).catch(() => undefined)
    clearCustomerToken()
    onSignedOut()
  }

  const balance = ledger?.balanceMicros ?? account?.balanceMicros ?? 0
  const np = account?.nowpayments
  const parsedAmount = Number(amountInput)
  const validAmount = Number.isFinite(parsedAmount) && parsedAmount >= (np?.minUsd ?? 5) && parsedAmount <= (np?.maxUsd ?? 10000)

  const basePrefix = import.meta.env.BASE_URL.replace(/\/$/, '')
  const downloadLedgerCsv = async () => {
    const token = getCustomerToken()
    if (!token) return
    try {
      const response = await fetch(`${basePrefix}/customer-api/ledger.csv`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (!response.ok) throw new Error('Export failed')
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `xlaunch-ledger-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch {
      toast.error(t('portal.errorUnexpected'))
    }
  }
  const openInvoiceReceipt = async (orderId: string) => {
    const token = getCustomerToken()
    if (!token) return
    try {
      const response = await fetch(`${basePrefix}/customer-api/invoices/${encodeURIComponent(orderId)}/receipt?format=html`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (!response.ok) throw new Error('Receipt unavailable')
      const html = await response.text()
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const w = window.open(url, '_blank', 'noopener,noreferrer')
      if (!w) {
        const a = document.createElement('a')
        a.href = url
        a.download = `xlaunch-receipt-${orderId}.html`
        document.body.appendChild(a)
        a.click()
        a.remove()
      }
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch {
      toast.error(t('portal.errorUnexpected'))
    }
  }

  const originBase = typeof window !== 'undefined' ? window.location.origin : 'https://gateway.xlaunch.work'
  const quickstartCurl = newKey
    ? `curl ${originBase}/v1/chat/completions \\\n  -H "Authorization: Bearer ${newKey}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'`
    : ''

  return (
    <div className="min-h-screen bg-background">
      <PortalHostHeader showHomeLink={!isCustomerHost()} />
      <div className="mx-auto max-w-4xl py-8 space-y-6 px-4 sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{t('portal.title')}</h1>
            <p className="text-xs text-muted-foreground mt-0.5">{account?.email}</p>
          </div>
          <Button variant="outline" size="sm" onClick={signOut}>
            <LogOut className="size-3.5 mr-1.5" />{t('portal.signOut')}
          </Button>
        </header>

        {checkoutParam === 'success' && (
          <div role="status" className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-800 dark:text-emerald-200">
            {t('portal.npCheckoutSuccessBanner')}
          </div>
        )}
        {checkoutParam === 'cancelled' && (
          <div role="status" className="rounded-2xl border bg-muted/60 px-4 py-3 text-xs text-muted-foreground">
            {t('portal.npCheckoutCancelBanner')}
          </div>
        )}

        {account?.emailVerified === false && (
          <div role="alert" className="rounded-2xl border border-amber-500/40 bg-amber-500/5 px-4 py-3.5 space-y-2">
            <p className="text-sm font-medium">{t('portal.verifyBannerTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('portal.verifyBannerBody')}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => resendVerification.mutate()}
              disabled={resendVerification.isPending}
            >
              {t('portal.resendVerification')}
            </Button>
          </div>
        )}

        {/* Top KPI Cards */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-2xl border bg-card p-4 shadow-xs">
            <p className="text-xs text-muted-foreground">{t('portal.balance')}</p>
            <p className={`mt-1 text-2xl font-semibold tabular-nums ${balance <= 0 ? 'text-destructive' : ''}`}>
              {formatUsd(balance)}
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {account?.billingEnabled === false
                ? t('portal.billingOff')
                : account
                  ? t('portal.rate', { rate: String(account.usdPerMillionTokens) })
                  : ''}
            </p>
          </div>

          <div className="rounded-2xl border bg-card p-4 shadow-xs">
            <p className="text-xs text-muted-foreground">{t('portal.kpiKeys')}</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums">{keys.length}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">6 wire formats</p>
          </div>

          <div className="rounded-2xl border bg-card p-4 shadow-xs">
            <p className="text-xs text-muted-foreground">{t('portal.kpiInvoices')}</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums">{invoices.length}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">{wallets.length} {t('portal.kpiWallets').toLowerCase()}</p>
          </div>

          <div className="rounded-2xl border bg-card p-4 shadow-xs">
            <p className="text-xs text-muted-foreground">{t('portal.kpiStatus')}</p>
            <div className="mt-1.5 flex items-center gap-1.5">
              <CheckCircle2
                className={`size-4 ${account?.emailVerified ? 'text-emerald-500' : 'text-amber-500'}`}
                aria-hidden="true"
              />
              <span className="text-sm font-medium">
                {account?.emailVerified ? t('portal.statusVerified') : t('portal.statusUnverified')}
              </span>
            </div>
          </div>
        </div>

        {/* Funding Hub: NOWPayments.io Checkout + Sandbox Simulator + Direct Wallets */}
        <Panel
          title={t('portal.addFunds')}
          description={t('portal.addFundsDesc')}
          badge={
            np?.sandbox ? (
              <Badge variant="outline" className="gap-1 border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300">
                <FlaskConical className="size-3" aria-hidden="true" />
                {t('portal.npSandboxBadge')}
              </Badge>
            ) : (
              <Badge variant="secondary" className="gap-1">
                <Coins className="size-3" aria-hidden="true" />
                {t('portal.npBadge')}
              </Badge>
            )
          }
        >
          <SegmentedControl
            value={fundingTab}
            onValueChange={setFundingTab}
            ariaLabel={t('portal.addFunds')}
            options={[
              { value: 'nowpayments', label: t('portal.tabNowPayments') },
              { value: 'wallet', label: t('portal.tabDirectWallet') },
            ]}
          />

          {fundingTab === 'nowpayments' ? (
            np && !np.enabled ? (
              <p className="text-xs text-muted-foreground">{t('portal.npDisabled')}</p>
            ) : (
              <div className="space-y-5">
                {np?.sandbox && (
                  <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-3.5 text-xs text-amber-800 dark:text-amber-200">
                    {t('portal.npSandboxHint')}
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label className="text-xs" htmlFor="np-amount">{t('portal.npAmountLabel')}</Label>
                    <div className="flex flex-wrap gap-1.5">
                      {TOPUP_PRESETS.map(preset => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setAmountInput(String(preset))}
                          className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                            Number(amountInput) === preset
                              ? 'border-foreground bg-foreground text-background'
                              : 'bg-muted/40 text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          ${preset}
                        </button>
                      ))}
                    </div>
                    <Input
                      id="np-amount"
                      inputMode="decimal"
                      value={amountInput}
                      onChange={(e) => setAmountInput(e.target.value)}
                      placeholder={t('portal.npCustomAmount')}
                    />
                  </div>

                  <div className="space-y-2">
                    <Label className="text-xs" htmlFor="np-currency">{t('portal.npCurrencyLabel')}</Label>
                    <Select value={payCurrency} onValueChange={(v) => setPayCurrency(v ?? 'any')}>
                      <SelectTrigger id="np-currency" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {INVOICE_CURRENCIES.map(item => (
                          <SelectItem key={item.value} value={item.value}>
                            {t(item.labelKey)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <Button
                    type="button"
                    className="cta-shimmer"
                    disabled={!validAmount || createCheckout.isPending || account?.emailVerified === false}
                    onClick={() => createCheckout.mutate()}
                  >
                    <Coins className="size-4" aria-hidden="true" />
                    {createCheckout.isPending ? t('portal.npCreating') : t('portal.npCreateCta')}
                  </Button>

                  {np?.sandbox && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!validAmount || simulatePayment.isPending || account?.emailVerified === false}
                      onClick={() => simulatePayment.mutate(undefined)}
                    >
                      <FlaskConical className="size-4" aria-hidden="true" />
                      {simulatePayment.isPending ? t('portal.npSimulating') : t('portal.npSimulateCta')}
                    </Button>
                  )}
                </div>

                {invoices.length > 0 && (
                  <div className="space-y-2 border-t pt-4">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-medium">{t('portal.npInvoicesTitle')}</p>
                      {invoices.length > 5 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setInvoicesExpanded(prev => !prev)}
                        >
                          {invoicesExpanded
                            ? t('portal.invoicesCollapse')
                            : t('portal.invoicesExpandAll', { count: String(invoices.length) })}
                        </Button>
                      )}
                    </div>
                    <ul className="divide-y">
                      {(invoicesExpanded ? invoices : invoices.slice(0, 5)).map(inv => (
                        <li key={inv.orderId} className="flex flex-wrap items-center gap-2.5 py-2 text-xs">
                          <code className="font-mono text-[11px] text-muted-foreground">{inv.orderId}</code>
                          <span className="font-medium tabular-nums">{formatUsd(inv.usdMicros)}</span>
                          {inv.payCurrency && (
                            <span className="uppercase text-muted-foreground">{inv.payCurrency}</span>
                          )}
                          {invoiceStatusBadge(inv.status, t)}
                          {inv.sandbox && <Badge variant="outline" className="text-[10px]">sandbox</Badge>}
                          <div className="ms-auto flex items-center gap-2">
                            {inv.status !== 'finished' && inv.invoiceUrl && !inv.invoiceUrl.includes('sandbox_order=') && (
                              <a
                                href={inv.invoiceUrl}
                                target="_blank"
                                rel="noreferrer"
                                className={buttonVariants({ variant: 'outline', size: 'xs' })}
                              >
                                {t('portal.npOpenInvoice')}
                                <ExternalLink className="size-3" aria-hidden="true" />
                              </a>
                            )}
                            {inv.status === 'finished' && (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                onClick={() => void openInvoiceReceipt(inv.orderId)}
                              >
                                <FileText className="size-3" aria-hidden="true" />
                                Receipt
                              </Button>
                            )}
                            {inv.status !== 'finished' && inv.sandbox && np?.sandbox && (
                              <Button
                                type="button"
                                variant="secondary"
                                size="xs"
                                disabled={simulatePayment.isPending}
                                onClick={() => simulatePayment.mutate(inv.orderId)}
                              >
                                {t('portal.npSimulateExisting')}
                              </Button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )
          ) : (
            <div className="space-y-4">
              {account?.treasury.sui && <AddressRow label={t('portal.treasurySui')} value={account.treasury.sui} />}
              {account?.treasury.evm && (
                <AddressRow
                  label={t('portal.treasuryEvm', {
                    chain: account.treasury.evmChain === 'both' ? t('portal.chainBothEvm') : account.treasury.evmChain,
                  })}
                  value={account.treasury.evm}
                />
              )}
              {!account?.treasury.sui && !account?.treasury.evm && (
                <p className="text-xs text-muted-foreground">{t('portal.noTreasury')}</p>
              )}

              <div className="border-t pt-4 space-y-3">
                <div>
                  <h3 className="text-xs font-semibold">{t('portal.wallets')}</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">{t('portal.walletsDesc')}</p>
                </div>
                {wallets.length === 0
                  ? <p className="text-xs text-muted-foreground">{t('portal.noWallets')}</p>
                  : (
                    <ul className="divide-y">
                      {wallets.map(wallet => (
                        <li key={wallet.id} className="flex items-center gap-3 py-2">
                          <Wallet className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="text-xs font-medium w-20 shrink-0">{wallet.chain}</span>
                          <code className="flex-1 font-mono text-[11px] truncate">{wallet.address}</code>
                          <ConfirmButton
                            onConfirm={() => removeWallet.mutate(wallet.id)}
                            size="icon-xs"
                            armedSize="xs"
                            armedClassName="text-destructive"
                            title={t('common.delete')}
                            aria-label={t('common.delete')}
                          >
                            <Trash2 className="size-3.5" />
                          </ConfirmButton>
                        </li>
                      ))}
                    </ul>
                  )}
                <form
                  className="flex flex-wrap items-center gap-2 pt-2"
                  onSubmit={(e) => { e.preventDefault(); if (address.trim()) addWallet.mutate() }}
                >
                  <Select value={chain} onValueChange={(value) => setChain(value ?? 'base')}>
                    <SelectTrigger className="w-40" aria-label={t('portal.chain')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {CHAINS.map(entry => <SelectItem key={entry.value} value={entry.value}>{t(entry.labelKey)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <Input
                    className="flex-1 min-w-48"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder={t('portal.walletPlaceholder')}
                    aria-label={t('portal.walletAddress')}
                  />
                  <Button type="submit" size="sm" disabled={!address.trim() || addWallet.isPending}>
                    <Plus className="size-3.5" />
                  </Button>
                </form>
              </div>
            </div>
          )}
        </Panel>

        {/* API Keys + Instant Quickstart Snippet */}
        <Panel title={t('portal.keys')} description={t('portal.keysDesc')}>
          {newKey && (
            <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/5 px-4 py-3.5 space-y-2.5">
              <p className="text-xs font-medium">{t('portal.keyOnce')}</p>
              <div className="flex items-center gap-2">
                <code className="flex-1 font-mono text-xs bg-muted px-3 py-2 rounded-lg select-all truncate">{newKey}</code>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => { void copyText(newKey).then(ok => { if (!ok) toast.error(t('common.copyFailed')) }) }}
                >
                  {t('common.copy')}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setNewKey(null)}>{t('common.dismiss')}</Button>
              </div>
              <div className="pt-1 space-y-1.5">
                <p className="text-[11px] text-muted-foreground">{t('portal.keyQuickstartTitle')}</p>
                <pre className="overflow-x-auto rounded-xl border bg-background p-3 font-mono text-[11px] leading-relaxed">
                  <code>{quickstartCurl}</code>
                </pre>
              </div>
            </div>
          )}
          {keys.length === 0
            ? <p className="text-xs text-muted-foreground">{t('portal.noKeys')}</p>
            : (
              <ul className="divide-y">
                {keys.map(key => (
                  <li key={key.id} className="flex items-center gap-3 py-2.5">
                    <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="text-xs font-medium truncate flex-1">{key.name}</span>
                    <code className="font-mono text-[11px] text-muted-foreground">{key.maskedKey}</code>
                    <ConfirmButton
                      onConfirm={() => removeKey.mutate(key.id)}
                      size="icon-xs"
                      armedSize="xs"
                      armedClassName="text-destructive"
                      title={t('common.delete')}
                      aria-label={t('common.delete')}
                    >
                      <Trash2 className="size-3.5" />
                    </ConfirmButton>
                  </li>
                ))}
              </ul>
            )}
          <form
            className="flex items-center gap-2 border-t pt-4"
            onSubmit={(e) => { e.preventDefault(); if (keyName.trim()) createKey.mutate() }}
          >
            <Input
              className="flex-1"
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              placeholder={t('portal.keyNamePlaceholder')}
              aria-label={t('portal.keyName')}
              maxLength={100}
            />
            <Button type="submit" size="sm" disabled={!keyName.trim() || createKey.isPending}>
              {t('portal.createKey')}
            </Button>
          </form>
        </Panel>

        {/* Hosted Xlaunch Harness Sessions (capped at 5 live) */}
        <Panel title={t('portal.harnessTitle')} description={t('portal.harnessDesc')}>
          {mintedHarness && (
            <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/5 px-4 py-3 space-y-2">
              <p className="text-xs font-medium">{t('portal.harnessMintedToken')}</p>
              <div className="flex items-center gap-2">
                <code className="flex-1 font-mono text-xs bg-muted px-3 py-1.5 rounded-lg truncate">
                  {mintedHarness.url ?? mintedHarness.token}
                </code>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void copyText(mintedHarness.url ?? mintedHarness.token).then(ok => {
                      if (!ok) toast.error(t('common.copyFailed'))
                    })
                  }}
                >
                  {t('common.copy')}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setMintedHarness(null)}>{t('common.dismiss')}</Button>
              </div>
            </div>
          )}

          {harnessSessions.length === 0
            ? <p className="text-xs text-muted-foreground">{t('portal.harnessNoSessions')}</p>
            : (
              <ul className="divide-y">
                {harnessSessions.map(item => (
                  <li key={item.id} className="flex items-center gap-3 py-2 text-xs">
                    <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="font-medium">{t('portal.harnessSessionLabel', { id: String(item.id) })}</span>
                    <span className="text-muted-foreground flex-1 truncate">
                      {t('portal.harnessExpires', { date: item.expiresAt })}
                    </span>
                    <ConfirmButton
                      onConfirm={() => revokeHarness.mutate(item.id)}
                      size="icon-xs"
                      armedSize="xs"
                      armedClassName="text-destructive"
                      title={t('common.delete')}
                      aria-label={t('common.delete')}
                    >
                      <Trash2 className="size-3.5" />
                    </ConfirmButton>
                  </li>
                ))}
              </ul>
            )}

          <div className="border-t pt-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={mintHarness.isPending || account?.emailVerified === false}
              onClick={() => mintHarness.mutate()}
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              {mintHarness.isPending ? t('portal.harnessOpening') : t('portal.harnessOpenCta')}
            </Button>
          </div>
        </Panel>

        <Panel
          title={t('portal.statement')}
          description={t('portal.statementDesc')}
          badge={
            ledger?.entries.length
              ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void downloadLedgerCsv()}
                  >
                    <Download className="size-3" aria-hidden="true" />
                    Export CSV
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setLedgerCollapsed(prev => !prev)}
                  >
                    {ledgerCollapsed ? t('portal.showSection') : t('portal.hideSection')}
                  </Button>
                </div>
              )
              : undefined
          }
        >
          {!ledger?.entries.length
            ? <p className="text-xs text-muted-foreground">{t('portal.noActivity')}</p>
            : ledgerCollapsed
              ? null
              : (() => {
                const filtered = ledgerFilter === 'all'
                  ? ledger.entries
                  : ledger.entries.filter(e => e.kind === ledgerFilter)
                const visible = ledgerExpanded ? filtered : filtered.slice(0, 8)
                return (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1" role="group" aria-label={t('portal.statement')}>
                        {(['all', 'credit', 'debit'] as const).map(kind => (
                          <button
                            key={kind}
                            type="button"
                            onClick={() => setLedgerFilter(kind)}
                            className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                              ledgerFilter === kind
                                ? 'border-foreground bg-foreground text-background font-medium'
                                : 'bg-muted/40 text-muted-foreground hover:text-foreground'
                            }`}
                          >
                            {kind === 'all'
                              ? t('portal.filterAll')
                              : kind === 'credit'
                                ? t('portal.filterCredits')
                                : t('portal.filterDebits')}
                          </button>
                        ))}
                      </div>
                      {filtered.length > 8 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setLedgerExpanded(prev => !prev)}
                        >
                          {ledgerExpanded
                            ? t('portal.invoicesCollapse')
                            : t('portal.invoicesExpandAll', { count: String(filtered.length) })}
                        </Button>
                      )}
                    </div>
                    <ul className="divide-y">
                      {visible.map(entry => (
                        <li key={entry.id} className="flex items-center gap-3 py-2.5 text-xs">
                          <span className="text-muted-foreground w-36 shrink-0 tabular-nums">{entry.createdAt}</span>
                          <span className="flex-1 truncate">
                            {entry.reason}
                            {entry.inputTokens + entry.outputTokens > 0 && (
                              <span className="text-muted-foreground">
                                {' '}({(entry.inputTokens + entry.outputTokens).toLocaleString()} {t('portal.tokens')})
                              </span>
                            )}
                          </span>
                          <span className={`font-medium tabular-nums ${entry.kind === 'credit' ? 'text-emerald-600 dark:text-emerald-400' : ''}`}>
                            {entry.kind === 'credit' ? '+' : '−'}{formatUsd(entry.usdMicros)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              })()}
        </Panel>
      </div>
    </div>
  )
}

/** The signed-out "I forgot my password" request form. */
function ForgotPassword() {
  const { t } = useI18n()
  const location = useLocation()
  const modeBase = location.pathname.startsWith('/portal') ? '/portal' : ''
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState(false)
  const [attempted, setAttempted] = useState(false)

  const emailError = !email.trim() ? t('validation.required') : !isEmail(email) ? t('validation.email') : null

  const submit = useMutation({
    mutationFn: () => customerFetch('/password-reset', {
      method: 'POST',
      body: JSON.stringify({ email: email.trim() }),
    }),
    meta: { silenceToast: true },
    onSuccess: () => setSent(true),
    onError: () => setError(t('portal.errorUnexpected')),
  })

  return (
    <AuthSplitLayout>
      <Panel title={t('portal.forgotTitle')} description={t('portal.forgotDesc')}>
        {sent
          ? (
            <div className="space-y-3">
              <p role="status" className="text-xs text-muted-foreground">{t('portal.forgotSent')}</p>
              <Link to={`${modeBase}/signin`} className={`${buttonVariants({ variant: 'outline' })} w-full`}>
                {t('portal.backToSignIn')}
              </Link>
            </div>
          )
          : (
            <form
              className="space-y-3"
              noValidate
              onSubmit={(e) => {
                e.preventDefault()
                if (emailError) { setAttempted(true); return }
                submit.mutate()
              }}
            >
              <div className="space-y-1.5">
                <Label className="text-xs" htmlFor="forgot-email">{t('portal.email')}</Label>
                <Input
                  id="forgot-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t('portal.emailPlaceholder')}
                  autoComplete="email"
                  aria-invalid={attempted && !!emailError}
                />
                {attempted && <FieldError error={emailError} />}
                {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
              </div>
              <Button type="submit" className="w-full" disabled={submit.isPending}>
                {t('portal.forgotSubmit')}
              </Button>
              <Link
                to={`${modeBase}/signin`}
                className="block text-center text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {t('portal.backToSignIn')}
              </Link>
            </form>
          )}
      </Panel>
    </AuthSplitLayout>
  )
}

/** Reset password landing view from emailed reset links. */
function ResetPassword({ token }: { token: string }) {
  const { t } = useI18n()
  const location = useLocation()
  const modeBase = location.pathname.startsWith('/portal') ? '/portal' : ''
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [done, setDone] = useState(false)

  const passwordError = !password
    ? t('validation.required')
    : password.length < PASSWORD_MIN
      ? t('validation.passwordMin', { min: PASSWORD_MIN })
      : null
  const confirmError = !confirm ? t('validation.required') : confirm !== password ? t('portal.passwordMismatch') : null

  const submit = useMutation({
    mutationFn: () => customerFetch<{ token: string }>('/password-reset/complete', {
      method: 'POST',
      body: JSON.stringify({ token, password }),
    }),
    meta: { silenceToast: true },
    onSuccess: (result) => {
      setCustomerToken(result.token)
      setDone(true)
    },
    onError: (err: unknown) => {
      setError(err instanceof Error && err.message ? err.message : t('portal.errorUnexpected'))
    },
  })

  return (
    <AuthSplitLayout>
      <Panel title={t('portal.resetTitle')}>
        {done
          ? (
            <div className="space-y-3">
              <p role="status" className="text-xs text-muted-foreground">{t('portal.resetDone')}</p>
              <Link to={`${modeBase}/signin`} className={`${buttonVariants()} w-full`}>
                {t('portal.resetContinue')}
              </Link>
            </div>
          )
          : (
            <form
              className="space-y-3"
              noValidate
              onSubmit={(e) => {
                e.preventDefault()
                if (passwordError || confirmError) { setAttempted(true); return }
                submit.mutate()
              }}
            >
              <div className="space-y-1.5">
                <Label className="text-xs" htmlFor="reset-password">{t('portal.newPassword')}</Label>
                <Input
                  id="reset-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t('portal.passwordPlaceholder')}
                  autoComplete="new-password"
                  aria-invalid={attempted && !!passwordError}
                />
                {attempted && <FieldError error={passwordError} />}
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs" htmlFor="reset-confirm">{t('portal.confirmPassword')}</Label>
                <Input
                  id="reset-confirm"
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder={t('portal.passwordPlaceholder')}
                  autoComplete="new-password"
                  aria-invalid={attempted && !!confirmError}
                />
                {attempted && <FieldError error={confirmError} />}
              </div>
              {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
              <Button type="submit" className="w-full" disabled={submit.isPending}>
                {t('portal.resetSubmit')}
              </Button>
              <Link
                to={`${modeBase}/forgot-password`}
                className="block text-center text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {t('portal.resetRequestNew')}
              </Link>
            </form>
          )}
      </Panel>
    </AuthSplitLayout>
  )
}

/** Verification landing view from emailed verification links. */
function VerifyEmail({ token }: { token: string }) {
  const { t } = useI18n()
  const location = useLocation()
  const modeBase = location.pathname.startsWith('/portal') ? '/portal' : ''

  const verify = useQuery({
    queryKey: ['portal-verify-email', token],
    queryFn: () => customerFetch(`/verify-email/${token}`),
    retry: false,
    staleTime: Infinity,
  })

  return (
    <AuthSplitLayout>
      <Panel title={t('portal.verifyTitle')}>
        {verify.isPending && <p className="text-xs text-muted-foreground">…</p>}
        {verify.isSuccess && (
          <div className="space-y-3">
            <p role="status" className="text-xs text-muted-foreground">{t('portal.verifyDone')}</p>
            <Link to={`${modeBase}/signin`} className={`${buttonVariants()} w-full`}>
              {t('portal.signIn')}
            </Link>
          </div>
        )}
        {verify.isError && (
          <div className="space-y-3">
            <p role="alert" className="text-xs text-destructive">
              {verify.error instanceof Error && verify.error.message ? verify.error.message : t('portal.verifyFailed')}
            </p>
            <Link to={`${modeBase}/signin`} className={`${buttonVariants({ variant: 'outline' })} w-full`}>
              {t('portal.signIn')}
            </Link>
          </div>
        )}
      </Panel>
    </AuthSplitLayout>
  )
}

/** The portal route. */
export default function PortalPage() {
  const location = useLocation()
  const [signedIn, setSignedIn] = useState(() => getCustomerToken() !== null)

  const base = location.pathname.replace(/^\/portal(?=\/|$)/, '')
  const resetToken = base.match(/^\/reset-password\/([^/]+)$/)?.[1]
  const verifyToken = base.match(/^\/verify-email\/([^/]+)$/)?.[1]

  if (resetToken !== undefined) return <ResetPassword token={resetToken} />
  if (verifyToken !== undefined) return <VerifyEmail token={verifyToken} />
  if (signedIn) return <SignedIn onSignedOut={() => setSignedIn(false)} />
  if (base === '/forgot-password') return <ForgotPassword />
  return <SignedOut onSignedIn={() => setSignedIn(true)} />
}
