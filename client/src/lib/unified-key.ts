import { useEffect } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { reauthFetch } from '@/components/keys/reauth-dialog'

/** Non-secret unified key summary safe to load automatically on dashboard pages. */
export interface UnifiedKeyMeta {
  maskedKey: string
  publicUrl?: string | null
  /** Populated automatically only on desktop loopback installs; never on web. */
  apiKey?: string
}

/** In-memory unlocked credential (populated only via explicit password step-up or desktop loopback). */
export interface UnifiedKeySecret {
  apiKey: string
  publicUrl?: string | null
}

export const UNIFIED_KEY_META_QUERY_KEY = ['unified-key-meta'] as const
export const UNIFIED_KEY_SECRET_QUERY_KEY = ['unified-key-secret'] as const

/** Fetch masked unified key metadata without consuming password-step-up lockout budget. */
export function useUnifiedKeyMeta(enabled = true) {
  const queryClient = useQueryClient()
  const metaQuery = useQuery<UnifiedKeyMeta>({
    queryKey: UNIFIED_KEY_META_QUERY_KEY,
    queryFn: () => apiFetch<UnifiedKeyMeta>('/api/settings/api-key/meta'),
    enabled,
    retry: false,
  })

  useEffect(() => {
    if (metaQuery.data?.apiKey) {
      queryClient.setQueryData<UnifiedKeySecret>(UNIFIED_KEY_SECRET_QUERY_KEY, {
        apiKey: metaQuery.data.apiKey,
        publicUrl: metaQuery.data.publicUrl,
      })
    }
  }, [metaQuery.data?.apiKey, metaQuery.data?.publicUrl, queryClient])

  const secretQuery = useQuery<UnifiedKeySecret | null>({
    queryKey: UNIFIED_KEY_SECRET_QUERY_KEY,
    queryFn: () => null,
    enabled: false,
    staleTime: Infinity,
    gcTime: Infinity,
  })

  return {
    ...metaQuery,
    apiKey: secretQuery.data?.apiKey ?? metaQuery.data?.apiKey ?? null,
    maskedKey: metaQuery.data?.maskedKey ?? '',
    publicUrl: secretQuery.data?.publicUrl ?? metaQuery.data?.publicUrl ?? null,
  }
}

/** Unlock and cache the plaintext unified key after step-up password verification. */
export async function unlockUnifiedKey(queryClient: QueryClient, password: string): Promise<UnifiedKeySecret> {
  const result = await reauthFetch<UnifiedKeySecret>('/api/settings/api-key', { method: 'GET' }, password)
  queryClient.setQueryData<UnifiedKeySecret>(UNIFIED_KEY_SECRET_QUERY_KEY, result)
  await queryClient.invalidateQueries({ queryKey: UNIFIED_KEY_META_QUERY_KEY })
  return result
}

/** Rotate the unified key after step-up password verification and refresh cached state. */
export async function regenerateUnifiedKeyWithPassword(
  queryClient: QueryClient,
  password: string,
): Promise<UnifiedKeySecret> {
  const result = await reauthFetch<UnifiedKeySecret>(
    '/api/settings/api-key/regenerate',
    { method: 'POST' },
    password,
  )
  queryClient.setQueryData<UnifiedKeySecret>(UNIFIED_KEY_SECRET_QUERY_KEY, result)
  await queryClient.invalidateQueries({ queryKey: UNIFIED_KEY_META_QUERY_KEY })
  return result
}
