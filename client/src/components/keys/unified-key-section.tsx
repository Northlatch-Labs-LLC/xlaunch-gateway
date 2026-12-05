import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { ApiError } from '@/lib/api'
import { copyText } from '@/lib/clipboard'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import {
  regenerateUnifiedKeyWithPassword,
  unlockUnifiedKey,
  useUnifiedKeyMeta,
} from '@/lib/unified-key'
import { ReauthDialog } from './reauth-dialog'

// The unified key read/regenerate are step-up protected server-side: the
// session alone cannot disclose or rotate the credential every inference
// client uses. This component loads non-secret masked metadata automatically
// via GET /api/settings/api-key/meta and prompts for password verification
// only when the operator clicks Show, Copy, or Regenerate (desktop loopback
// installs skip re-auth automatically server-side).
export function UnifiedKeySection() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [showKey, setShowKey] = useState(false)
  const [copied, setCopied] = useState(false)
  const [pending, setPending] = useState<null | 'read' | 'copy' | 'regenerate'>(null)

  const {
    apiKey,
    maskedKey,
    publicUrl,
    isError,
    error,
    refetch,
  } = useUnifiedKeyMeta()

  async function performCopy(secret: string) {
    if (!await copyText(secret)) {
      toast.error(t('common.copyFailed'))
      return
    }
    setCopied(true)
    toast.success(t('keys.copiedKey'))
    setTimeout(() => setCopied(false), 1500)
  }

  async function gatedAction(password: string) {
    if (pending === 'regenerate') {
      const updated = await regenerateUnifiedKeyWithPassword(queryClient, password)
      setShowKey(true)
      await performCopy(updated.apiKey)
      return
    }
    const unlocked = await unlockUnifiedKey(queryClient, password)
    if (pending === 'read') setShowKey(true)
    if (pending === 'copy') await performCopy(unlocked.apiKey)
  }

  const masked = maskedKey || '…'
  const devPort = typeof __SERVER_PORT__ !== 'undefined' ? __SERVER_PORT__ : '3001'
  const baseUrl = publicUrl
    ? `${publicUrl}/v1`
    : import.meta.env.DEV
      ? `http://${window.location.hostname}:${devPort}/v1`
      : `${window.location.origin}/v1`
  const apiStatus = (error as ApiError | null)?.status
  const networkDown = isError && apiStatus == null

  function handleShowToggle() {
    if (showKey) {
      setShowKey(false)
      return
    }
    if (apiKey) {
      setShowKey(true)
      return
    }
    setPending('read')
  }

  function handleCopy() {
    if (apiKey) {
      void performCopy(apiKey)
      return
    }
    setPending('copy')
  }

  return (
    <section className="rounded-3xl border bg-card p-5">
      <div className="flex items-start justify-between gap-4 mb-3">
        <div>
          <h2 className="text-sm font-medium">{t('keys.unifiedKey')}</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            {t('keys.unifiedKeyDescBefore')}<code className="font-mono">api_key</code>{t('keys.unifiedKeyDescAfter')}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setPending('regenerate')}
          disabled={networkDown}
        >
          {t('keys.regenerate')}
        </Button>
      </div>

      {isError ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
          <span>
            {import.meta.env.DEV
              ? (
                <>
                  {t('keys.serverUnreachableBefore')}
                  <code className="font-mono">{baseUrl.replace('/v1', '')}</code>
                  {t('keys.serverUnreachableAfter')}
                </>
              )
              : (
                <>
                  {t('keys.serverErrorProd')}
                  <code className="font-mono">{baseUrl.replace('/v1', '')}</code>
                  {t('keys.serverErrorProdAfter')}
                </>
              )}
          </span>
          <Button type="button" variant="outline" size="xs" onClick={() => void refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <code className="flex-1 font-mono text-xs bg-muted px-3 py-2 rounded-lg select-all truncate tabular-nums">
            {showKey && apiKey ? apiKey : masked}
          </code>
          <Button variant="outline" size="sm" onClick={handleShowToggle}>
            {showKey && apiKey ? t('keys.hideKey') : t('keys.showKey')}
          </Button>
          <Button variant="outline" size="sm" onClick={handleCopy}>
            {copied ? t('keys.copiedKey') : t('keys.copyKey')}
          </Button>
        </div>
      )}

      <div className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
        <span className="text-muted-foreground">{t('keys.baseUrl')}</span>
        <code className="font-mono">{baseUrl}</code>
        <span className="text-muted-foreground">{t('keys.endpointChat')}</span>
        <code className="font-mono">/v1/chat/completions</code>
        <span className="text-muted-foreground">{t('keys.endpointResponses')}</span>
        <code className="font-mono">/v1/responses</code>
        <span className="text-muted-foreground">{t('keys.endpointMessages')}</span>
        <code className="font-mono">/v1/messages <span className="text-muted-foreground">({t('keys.endpointMessagesHint')})</span></code>
      </div>

      {pending !== null && (
        <ReauthDialog
          title={pending === 'regenerate' ? t('keys.regenerate') : t('keys.unifiedKey')}
          confirmLabel={
            pending === 'regenerate'
              ? t('keys.regenerate')
              : pending === 'copy'
                ? t('keys.copyKey')
                : t('keys.showKey')
          }
          action={gatedAction}
          onSuccess={() => setPending(null)}
          onOpenChange={open => { if (!open) setPending(null) }}
        />
      )}
    </section>
  )
}
