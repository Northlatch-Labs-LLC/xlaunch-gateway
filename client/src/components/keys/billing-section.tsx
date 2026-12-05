import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, RefreshCw, Trash2, XCircle } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { formatUsd } from '@/lib/customer-api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmButton } from '@/components/confirm-button'
import { toast } from '@/lib/toast'
import { useI18n } from '@/i18n'

// The operator's billing surface: what inference costs, NOWPayments checkout
// controls, on-chain watcher configuration, customer ledger adjustments, and
// arrived settlements.

interface BillingSettings {
  billingEnabled: boolean
  usdPerMillionTokens: number
  suiUsdRate: number
  paymentsEnabled: boolean
  suiTreasury: string | null
  suiRpc: string
  evmChain: 'ethereum' | 'base' | 'both'
  evmTreasury: string | null
  evmRpc: string | null
  evmUsdc: string
  ethereumRpc: string | null
  ethereumUsdc: string
  nowpaymentsEnabled: boolean
  nowpaymentsSandbox: boolean
  nowpaymentsMinUsd: number
  nowpaymentsMaxUsd: number
  nowpaymentsApiKeySet: boolean
  nowpaymentsIpnSecretSet: boolean
}

interface CustomerRow {
  id: number
  email: string
  balanceMicros: number
  disabled: boolean
  keyCount: number
  walletCount: number
  createdAt: string
}

interface PaymentRow {
  id: number
  chain: string
  txHash: string
  fromAddress: string
  asset: string
  usdMicros: number
  status: string
  email: string | null
  seenAt: string
}

/** A labelled field, so every setting lines up the same way. */
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium">{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  )
}

export function BillingSection() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Partial<BillingSettings>>({})
  const [rateText, setRateText] = useState<{ usdPerMillionTokens?: string; suiUsdRate?: string }>({})
  const [adjustTarget, setAdjustTarget] = useState<CustomerRow | null>(null)
  const [adjustUsdText, setAdjustUsdText] = useState('10')
  const [adjustReasonText, setAdjustReasonText] = useState('')

  const editRate = (field: 'usdPerMillionTokens' | 'suiUsdRate', text: string): void => {
    setRateText(previous => ({ ...previous, [field]: text }))
    const parsed = Number(text)
    if (text.trim() === '' || !Number.isFinite(parsed) || parsed < 0) return
    setDraft(previous => ({ ...previous, [field]: parsed }))
  }

  const clearEdits = (): void => { setDraft({}); setRateText({}) }

  const { data: settings } = useQuery<BillingSettings>({
    queryKey: ['billing-settings'],
    queryFn: () => apiFetch('/api/billing/settings'),
  })
  const { data: customers = [] } = useQuery<CustomerRow[]>({
    queryKey: ['billing-customers'],
    queryFn: () => apiFetch('/api/billing/customers'),
  })
  const { data: payments = [] } = useQuery<PaymentRow[]>({
    queryKey: ['billing-payments'],
    queryFn: () => apiFetch('/api/billing/payments'),
  })

  const invalidate = (key: string) => void queryClient.invalidateQueries({ queryKey: [key] })

  const save = useMutation({
    mutationFn: (patch: Partial<BillingSettings>) =>
      apiFetch<BillingSettings>('/api/billing/settings', { method: 'PUT', body: JSON.stringify(patch) }),
    onSuccess: () => { clearEdits(); invalidate('billing-settings') },
  })
  const adjust = useMutation({
    mutationFn: ({ id, usd, reason }: { id: number; usd: number; reason: string }) =>
      apiFetch(`/api/billing/customers/${String(id)}/adjust`, {
        method: 'POST',
        body: JSON.stringify({ usd, reason: reason.trim() || 'operator adjustment' }),
      }),
    onSuccess: () => {
      setAdjustTarget(null)
      invalidate('billing-customers')
    },
  })
  const setDisabled = useMutation({
    mutationFn: ({ id, disabled }: { id: number; disabled: boolean }) =>
      apiFetch(`/api/billing/customers/${String(id)}`, { method: 'PATCH', body: JSON.stringify({ disabled }) }),
    onSuccess: () => invalidate('billing-customers'),
  })
  const removeCustomer = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/billing/customers/${String(id)}`, { method: 'DELETE' }),
    onSuccess: () => { invalidate('billing-customers'); invalidate('billing-payments') },
  })
  const poll = useMutation({
    mutationFn: () => apiFetch<{ sui: number; evm: number }>('/api/billing/poll', { method: 'POST' }),
    onSuccess: (result) => {
      toast.success(t('billing.polled', { count: String(result.sui + result.evm) }))
      invalidate('billing-payments'); invalidate('billing-customers')
    },
  })

  if (!settings) return null
  const value = { ...settings, ...draft }
  const dirty = Object.keys(draft).length > 0

  return (
    <div className="space-y-5">
      <section className="rounded-3xl border bg-card p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-medium">{t('billing.pricing')}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">{t('billing.pricingDesc')}</p>
          </div>
          <Switch
            checked={value.billingEnabled}
            onCheckedChange={(billingEnabled) => save.mutate({ billingEnabled })}
            aria-label={t('billing.enabled')}
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('billing.pricePerMtok')} hint={t('billing.pricePerMtokHint')}>
            <Input
              inputMode="decimal"
              value={rateText.usdPerMillionTokens ?? String(value.usdPerMillionTokens)}
              onChange={(e) => { editRate('usdPerMillionTokens', e.target.value) }}
            />
          </Field>
          <Field label={t('billing.suiRate')} hint={t('billing.suiRateHint')}>
            <Input
              inputMode="decimal"
              value={rateText.suiUsdRate ?? String(value.suiUsdRate)}
              onChange={(e) => { editRate('suiUsdRate', e.target.value) }}
            />
          </Field>
        </div>
        {Boolean(value.suiTreasury?.trim()) && value.suiUsdRate <= 0 && (
          <div role="alert" className="flex items-start gap-2 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
            <AlertTriangle className="size-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{t('billing.suiZeroRateWarning')}</span>
          </div>
        )}
      </section>

      {/* NOWPayments.io Checkout & Sandbox Controls */}
      <section className="rounded-3xl border bg-card p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-medium">{t('billing.nowpaymentsTitle')}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">{t('billing.nowpaymentsDesc')}</p>
          </div>
          <Switch
            checked={value.nowpaymentsEnabled}
            onCheckedChange={(nowpaymentsEnabled) => save.mutate({ nowpaymentsEnabled })}
            aria-label={t('billing.nowpaymentsEnabled')}
          />
        </div>

        <div className="flex flex-wrap gap-2">
          <Badge variant="outline" className="gap-1.5 text-[11px]">
            {settings.nowpaymentsApiKeySet
              ? <CheckCircle2 className="size-3 text-emerald-500" />
              : <XCircle className="size-3 text-muted-foreground" />}
            {t('billing.nowpaymentsApiKey')}: {settings.nowpaymentsApiKeySet ? t('billing.nowpaymentsConfigured') : t('billing.nowpaymentsMissing')}
          </Badge>
          <Badge variant="outline" className="gap-1.5 text-[11px]">
            {settings.nowpaymentsIpnSecretSet
              ? <CheckCircle2 className="size-3 text-emerald-500" />
              : <XCircle className="size-3 text-muted-foreground" />}
            {t('billing.nowpaymentsIpnSecret')}: {settings.nowpaymentsIpnSecretSet ? t('billing.nowpaymentsConfigured') : t('billing.nowpaymentsMissing')}
          </Badge>
        </div>

        <div className="flex items-start justify-between gap-4 rounded-2xl border bg-muted/30 p-3.5">
          <div>
            <p className="text-xs font-medium">{t('billing.nowpaymentsSandbox')}</p>
            <p className="text-[11px] text-muted-foreground mt-0.5">{t('billing.nowpaymentsSandboxHint')}</p>
          </div>
          <Switch
            checked={value.nowpaymentsSandbox}
            onCheckedChange={(nowpaymentsSandbox) => save.mutate({ nowpaymentsSandbox })}
            aria-label={t('billing.nowpaymentsSandbox')}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('billing.nowpaymentsMinUsd')}>
            <Input
              inputMode="numeric"
              value={String(value.nowpaymentsMinUsd)}
              onChange={(e) => {
                const n = Number(e.target.value)
                if (Number.isInteger(n) && n >= 1) setDraft({ ...draft, nowpaymentsMinUsd: n })
              }}
            />
          </Field>
          <Field label={t('billing.nowpaymentsMaxUsd')}>
            <Input
              inputMode="numeric"
              value={String(value.nowpaymentsMaxUsd)}
              onChange={(e) => {
                const n = Number(e.target.value)
                if (Number.isInteger(n) && n >= 1) setDraft({ ...draft, nowpaymentsMaxUsd: n })
              }}
            />
          </Field>
        </div>
      </section>

      <section className="rounded-3xl border bg-card p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-medium">{t('billing.payments')}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">{t('billing.paymentsDesc')}</p>
          </div>
          <Switch
            checked={value.paymentsEnabled}
            onCheckedChange={(paymentsEnabled) => save.mutate({ paymentsEnabled })}
            aria-label={t('billing.watcherEnabled')}
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('billing.suiTreasury')} hint={t('billing.suiTreasuryHint')}>
            <Input
              value={value.suiTreasury ?? ''}
              placeholder="0x…"
              onChange={(e) => setDraft({ ...draft, suiTreasury: e.target.value })}
            />
          </Field>
          <Field label={t('billing.suiRpc')}>
            <Input
              value={value.suiRpc}
              onChange={(e) => setDraft({ ...draft, suiRpc: e.target.value })}
            />
          </Field>
          <Field label={t('billing.evmChain')}>
            <Select
              value={value.evmChain}
              onValueChange={(chain) => setDraft({ ...draft, evmChain: (chain ?? 'base') as 'ethereum' | 'base' | 'both' })}
            >
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="base">Base</SelectItem>
                <SelectItem value="ethereum">Ethereum</SelectItem>
                <SelectItem value="both">{t('billing.evmChainBoth')}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label={t('billing.evmTreasury')} hint={t('billing.evmTreasuryHint')}>
            <Input
              value={value.evmTreasury ?? ''}
              placeholder="0x…"
              onChange={(e) => setDraft({ ...draft, evmTreasury: e.target.value })}
            />
          </Field>
          <Field label={t('billing.evmRpc')} hint={t('billing.evmRpcHint')}>
            <Input
              value={value.evmRpc ?? ''}
              placeholder="https://…"
              onChange={(e) => setDraft({ ...draft, evmRpc: e.target.value })}
            />
          </Field>
          <Field label={t('billing.usdcContract')} hint={t('billing.usdcContractHint')}>
            <Input
              value={value.evmUsdc}
              onChange={(e) => setDraft({ ...draft, evmUsdc: e.target.value })}
            />
          </Field>
          {value.evmChain === 'both' && (
            <>
              <Field label={t('billing.ethereumRpc')} hint={t('billing.ethereumRpcHint')}>
                <Input
                  value={value.ethereumRpc ?? ''}
                  placeholder="https://…"
                  onChange={(e) => setDraft({ ...draft, ethereumRpc: e.target.value })}
                />
              </Field>
              <Field label={t('billing.ethereumUsdc')}>
                <Input
                  value={value.ethereumUsdc}
                  onChange={(e) => setDraft({ ...draft, ethereumUsdc: e.target.value })}
                />
              </Field>
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate(draft)}>
            {t('common.save')}
          </Button>
          {dirty && (
            <Button variant="ghost" size="sm" onClick={clearEdits}>{t('common.cancel')}</Button>
          )}
          <Button variant="outline" size="sm" disabled={poll.isPending} onClick={() => poll.mutate()}>
            <RefreshCw className="size-3.5 mr-1.5" />{t('billing.pollNow')}
          </Button>
        </div>
      </section>

      <section className="rounded-3xl border bg-card p-5 space-y-4">
        <div>
          <h2 className="text-sm font-medium">{t('billing.customers')}</h2>
          <p className="text-xs text-muted-foreground mt-0.5">{t('billing.customersDesc')}</p>
        </div>
        {customers.length === 0
          ? <p className="text-xs text-muted-foreground">{t('billing.noCustomers')}</p>
          : (
            <ul className="divide-y">
              {customers.map(customer => (
                <li key={customer.id} className="flex items-center gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium truncate">{customer.email}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {t('billing.customerMeta', {
                        keys: String(customer.keyCount),
                        wallets: String(customer.walletCount),
                      })}
                    </p>
                  </div>
                  <span className={`text-xs tabular-nums ${customer.balanceMicros <= 0 ? 'text-destructive' : ''}`}>
                    {formatUsd(customer.balanceMicros)}
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setAdjustTarget(customer)
                      setAdjustUsdText('10')
                      setAdjustReasonText(t('billing.adjustReasonDefault'))
                    }}
                  >
                    {t('billing.adjust')}
                  </Button>
                  <Switch
                    size="sm"
                    checked={!customer.disabled}
                    onCheckedChange={(enabled) => setDisabled.mutate({ id: customer.id, disabled: !enabled })}
                    aria-label={t('billing.customerEnabled')}
                  />
                  <ConfirmButton
                    onConfirm={() => removeCustomer.mutate(customer.id)}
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
      </section>

      <section className="rounded-3xl border bg-card p-5 space-y-4">
        <div>
          <h2 className="text-sm font-medium">{t('billing.arrived')}</h2>
          <p className="text-xs text-muted-foreground mt-0.5">{t('billing.arrivedDesc')}</p>
        </div>
        {payments.length === 0
          ? <p className="text-xs text-muted-foreground">{t('billing.noPayments')}</p>
          : (
            <ul className="divide-y">
              {payments.map(payment => (
                <li key={payment.id} className="flex items-center gap-3 py-2 text-xs">
                  <span className="text-muted-foreground w-36 shrink-0">{payment.seenAt}</span>
                  <span className="w-24 shrink-0 font-mono">{payment.chain}</span>
                  <span className="flex-1 truncate">
                    {payment.email ?? <span className="text-destructive">{t('billing.unmatched')}</span>}
                    <span className="text-muted-foreground font-mono"> {payment.fromAddress.slice(0, 14)}…</span>
                  </span>
                  <span className="tabular-nums">{formatUsd(payment.usdMicros)} {payment.asset}</span>
                </li>
              ))}
            </ul>
          )}
      </section>

      {/* Accessible Dialog replacing window.prompt() */}
      <Dialog open={adjustTarget !== null} onOpenChange={(open) => { if (!open) setAdjustTarget(null) }}>
        <DialogPopup maxWidth="max-w-md">
          <DialogTitle>{t('billing.adjustTitle')}</DialogTitle>
          <DialogDescription className="mt-1">
            {adjustTarget ? t('billing.adjustDesc', { email: adjustTarget.email }) : ''}
          </DialogDescription>
          <form
            className="mt-4 space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (!adjustTarget) return
              const usd = Number(adjustUsdText)
              if (!Number.isFinite(usd) || usd === 0) return
              adjust.mutate({ id: adjustTarget.id, usd, reason: adjustReasonText })
            }}
          >
            <Field label={t('billing.adjustAmount')}>
              <Input
                inputMode="decimal"
                value={adjustUsdText}
                onChange={(e) => setAdjustUsdText(e.target.value)}
              />
            </Field>
            <Field label={t('billing.adjustReason')}>
              <Input
                value={adjustReasonText}
                onChange={(e) => setAdjustReasonText(e.target.value)}
                maxLength={200}
              />
            </Field>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setAdjustTarget(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={adjust.isPending || !Number.isFinite(Number(adjustUsdText)) || Number(adjustUsdText) === 0}
              >
                {t('billing.adjustSubmit')}
              </Button>
            </div>
          </form>
        </DialogPopup>
      </Dialog>
    </div>
  )
}
