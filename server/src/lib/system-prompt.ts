import crypto from 'crypto';
import type { ChatMessage } from '@xlaunch-gateway/shared/types.js';
import { getDb, getUnifiedApiKey } from '../db/index.js';
import { setClientProfile } from './client-context.js';

// Per-client API keys with server-enforced system prompts (#411). A client
// profile is a second kind of inference credential: it authenticates ONLY the
// /v1 inference surface (proxy + responses), never the /api dashboard routes —
// those require a dashboard session (middleware/requireAuth). The unified key
// keeps today's behavior exactly: full inference access, no injected prompt.

export const CLIENT_PROFILE_KEY_PREFIX = 'sk-cp-';

// Constant-time string comparison for inference credentials. Plain `===` leaks
// length and per-character timing, which a network attacker could in principle
// use to recover the key one byte at a time.
export function timingSafeStringEqual(provided: string, expected: string): boolean {
  // Use HMAC to produce fixed-length digests so timingSafeEqual always
  // receives same-length buffers regardless of input length. This eliminates
  // both the per-character timing leak and the length-branch timing leak that
  // the Buffer.alloc-on-mismatch approach had.
  const key = Buffer.alloc(32);
  const a = crypto.createHmac('sha256', key).update(provided).digest();
  const b = crypto.createHmac('sha256', key).update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function mintClientProfileKey(): string {
  return `${CLIENT_PROFILE_KEY_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
}

// Profile keys are stored and looked up by SHA-256 digest, so the DB never
// holds the plaintext for auth purposes (the encrypted copy exists only for
// masked display in the dashboard). The digest also makes the indexed lookup
// timing-independent of the secret's bytes.
export function hashClientProfileKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export type ResolvedAuth =
  | { kind: 'unified'; systemPrompt: null; allowedModels?: null }
  | { kind: 'profile'; profileId: number; name: string; systemPrompt: string | null; allowedModels: string[] | null };

interface ProfileRow {
  id: number;
  name: string;
  system_prompt: string | null;
  enabled: number;
  allowed_models?: string | null;
}

/**
 * Parse a stored JSON array of allowed model patterns into a normalized list,
 * or null when unrestricted.
 */
export function parseAllowedModels(raw: string | null | undefined): string[] | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const cleaned = [...new Set(
      parsed
        .filter((v): v is string => typeof v === 'string')
        .map(v => v.trim())
        .filter(Boolean),
    )];
    return cleaned.length > 0 ? cleaned : null;
  } catch {
    return null;
  }
}

/**
 * Normalize an incoming array of allowed model patterns for DB persistence.
 * Returns null when empty/absent (unrestricted).
 */
export function serializeAllowedModels(models: readonly string[] | null | undefined): string | null {
  if (!models || models.length === 0) return null;
  const cleaned = [...new Set(models.map(v => v.trim()).filter(Boolean))];
  return cleaned.length > 0 ? JSON.stringify(cleaned) : null;
}

/**
 * Check whether an authenticated caller is allowed to request a given model.
 * Unified keys and profiles with no allowlist may access all models. Profiles
 * with a non-empty allowlist must specify a matching model (so "auto" cannot
 * bypass a key's model restriction).
 */
export function isModelAllowedForAuth(auth: ResolvedAuth, requestedModel: string | null | undefined): boolean {
  if (auth.kind !== 'profile' || !auth.allowedModels || auth.allowedModels.length === 0) {
    return true;
  }
  const target = requestedModel?.trim().toLowerCase() ?? '';
  if (!target || target === 'auto' || target.startsWith('auto:')) {
    return false;
  }
  const shortTarget = target.includes('/') ? target.slice(target.indexOf('/') + 1) : target;
  for (const rawPattern of auth.allowedModels) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (target.startsWith(prefix) || shortTarget.startsWith(prefix)) return true;
    } else if (target === pattern || shortTarget === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve an inference credential. The unified key maps to today's behavior
 * (no enforced prompt); a client-profile key carries its own prompt; a
 * disabled profile is rejected exactly like an unknown key so a revoked
 * client can't distinguish "disabled" from "deleted".
 */
export function resolveAuth(token: string | undefined): ResolvedAuth | null {
  if (!token) return null;
  if (timingSafeStringEqual(token, getUnifiedApiKey())) {
    return { kind: 'unified', systemPrompt: null };
  }
  if (!token.startsWith(CLIENT_PROFILE_KEY_PREFIX)) return null;
  const row = getDb().prepare(
    'SELECT id, name, system_prompt, enabled, allowed_models FROM client_profiles WHERE token_hash = ?',
  ).get(hashClientProfileKey(token)) as ProfileRow | undefined;
  if (!row || !row.enabled) return null;
  const prompt = row.system_prompt != null && row.system_prompt.trim().length > 0
    ? row.system_prompt
    : null;
  // Attribute everything this request logs to the profile, so spend caps and
  // per-consumer analytics see it without threading the id through call sites.
  setClientProfile(row.id);
  return {
    kind: 'profile',
    profileId: row.id,
    name: row.name,
    systemPrompt: prompt,
    allowedModels: parseAllowedModels(row.allowed_models),
  };
}

/**
 * Prepend the server-enforced system prompt. It goes FIRST, ahead of any
 * caller-supplied system message, so the enforced instructions take priority
 * while the caller's own system message is preserved after it — the caller
 * can add context but cannot override or remove the profile's prompt.
 * An empty/null prompt is a neutral passthrough: nothing is injected.
 */
export function prependSystemPrompt(messages: ChatMessage[], prompt: string | null | undefined): ChatMessage[] {
  if (prompt == null || prompt.trim().length === 0) return messages;
  return [{ role: 'system', content: prompt }, ...messages];
}
