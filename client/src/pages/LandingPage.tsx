import { useContext, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  Braces,
  Check,
  ChevronDown,
  Coins,
  Copy,
  Database,
  Eye,
  FileText,
  FlaskConical,
  Globe,
  KeyRound,
  Layers,
  Moon,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Sun,
  Terminal,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { copyText } from '@/lib/clipboard'
import { toast } from '@/lib/toast'
import { useI18n } from '@/i18n'
import type { Locale } from '@/i18n/locale-config'
import { ThemeContext } from '@/theme-context'

// The public landing page: primary customer acquisition & usage-metered revenue
// funnel for https://gateway.xlaunch.work. Every visible string routes through
// i18n keys so en/fr/es stay in strict parity.

const API_DOCS_URL = '/v1/docs'
const HARNESS_URL = 'https://xlaunch.work'

/** The wire formats the gateway speaks, as interactive chips under the hero. */
const WIRE_FORMATS = [
  'landing.formats.openai',
  'landing.formats.anthropic',
  'landing.formats.responses',
  'landing.formats.gemini',
  'landing.formats.ollama',
  'landing.formats.mcp',
] as const

interface Feature {
  id: string
  icon: LucideIcon
  titleKey: string
  descKey: string
  tag: string
}

const FEATURES: Feature[] = [
  { id: 'wire', icon: Braces, titleKey: 'landing.features.wire.title', descKey: 'landing.features.wire.desc', tag: '6 protocols' },
  { id: 'failover', icon: RefreshCw, titleKey: 'landing.features.failover.title', descKey: 'landing.features.failover.desc', tag: '0 dropped turns' },
  { id: 'quotas', icon: KeyRound, titleKey: 'landing.features.quotas.title', descKey: 'landing.features.quotas.desc', tag: 'per-key caps' },
  { id: 'cache', icon: Database, titleKey: 'landing.features.cache.title', descKey: 'landing.features.cache.desc', tag: '< 1 ms hit' },
  { id: 'compression', icon: FileText, titleKey: 'landing.features.compression.title', descKey: 'landing.features.compression.desc', tag: 'lossless' },
  { id: 'analytics', icon: BarChart3, titleKey: 'landing.features.analytics.title', descKey: 'landing.features.analytics.desc', tag: 'micro-dollar ledger' },
  { id: 'starter', icon: Sparkles, titleKey: 'landing.features.starter.title', descKey: 'landing.features.starter.desc', tag: '$5 FREE' },
  { id: 'settlement', icon: Coins, titleKey: 'landing.features.settlement.title', descKey: 'landing.features.settlement.desc', tag: 'CRYPTO + ON-CHAIN' },
]

type StrategyId = 'balanced' | 'cost' | 'fastest' | 'smartest'

const STRATEGY_ROUTES: Record<StrategyId, { primary: string; backup: string; latencyMs: number }> = {
  balanced: { primary: 'google/gemini-3.5-flash', backup: 'openrouter/qwen3-coder', latencyMs: 185 },
  cost: { primary: 'nvidia/nemotron-ultra', backup: 'cloudflare/kimi-k2.6', latencyMs: 210 },
  fastest: { primary: 'groq/llama-3.3-70b', backup: 'cerebras/qwen-3-32b', latencyMs: 92 },
  smartest: { primary: 'anthropic/claude-sonnet-4', backup: 'openai/gpt-5', latencyMs: 390 },
}

type SdkClientId = 'claude' | 'cursor' | 'codex' | 'openai' | 'anthropic' | 'curl'

const SDK_SNIPPETS: Record<SdkClientId, { label: string; endpoint: string; code: string }> = {
  claude: {
    label: 'Claude Code',
    endpoint: '/v1/messages',
    code: `export ANTHROPIC_BASE_URL="https://gateway.xlaunch.work/v1"
export ANTHROPIC_AUTH_TOKEN="xlaunch-your-api-key"
claude "Audit this repository for race conditions"`,
  },
  cursor: {
    label: 'Cursor',
    endpoint: '/v1/chat/completions',
    code: `// Settings → Models → Override OpenAI Base URL
{
  "baseUrl": "https://gateway.xlaunch.work/v1",
  "apiKey": "xlaunch-your-api-key",
  "model": "auto"
}`,
  },
  codex: {
    label: 'Codex CLI',
    endpoint: '/v1/responses',
    code: `# ~/.codex/config.toml
model = "auto"
wire_api = "responses"

[model_providers.xlaunch]
base_url = "https://gateway.xlaunch.work/v1"
env_key = "XLAUNCH_API_KEY"`,
  },
  openai: {
    label: 'OpenAI SDK',
    endpoint: '/v1/chat/completions',
    code: `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://gateway.xlaunch.work/v1",
  apiKey: process.env.XLAUNCH_API_KEY,
});

const res = await client.chat.completions.create({
  model: "auto",
  messages: [{ role: "user", content: "Ship it." }],
});`,
  },
  anthropic: {
    label: 'Anthropic SDK',
    endpoint: '/v1/messages',
    code: `import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "https://gateway.xlaunch.work",
  apiKey: process.env.XLAUNCH_API_KEY,
});

const msg = await client.messages.create({
  model: "auto",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Explain the failover trace." }],
});`,
  },
  curl: {
    label: 'cURL',
    endpoint: '/v1/chat/completions',
    code: `curl https://gateway.xlaunch.work/v1/chat/completions \\
  -H "Authorization: Bearer xlaunch-your-api-key" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'`,
  },
}

const VOLUME_PRESETS = [
  { tokensM: 10, label: '10M' },
  { tokensM: 50, label: '50M' },
  { tokensM: 250, label: '250M' },
  { tokensM: 1000, label: '1B' },
] as const

const LOCALE_LABELS: Record<Locale, string> = {
  en: 'EN',
  fr: 'FR',
  es: 'ES',
}

interface CatalogModel {
  id: string
  displayName: string
  platform: string
  contextWindow: number | null
  supportsTools: boolean
  supportsVision: boolean
}

interface CatalogPayload {
  totalModels: number
  totalProviders: number
  models: CatalogModel[]
}

const FALLBACK_CATALOG: CatalogPayload = {
  totalModels: 99,
  totalProviders: 16,
  models: [
    { id: 'qwen/qwen3-coder:free', displayName: 'Qwen3 Coder', platform: 'openrouter', contextWindow: 1048576, supportsTools: true, supportsVision: false },
    { id: 'gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', platform: 'google', contextWindow: 1048576, supportsTools: true, supportsVision: true },
    { id: 'anthropic/claude-sonnet-4', displayName: 'Claude Sonnet 4', platform: 'anthropic', contextWindow: 200000, supportsTools: true, supportsVision: true },
    { id: 'openai/gpt-5', displayName: 'GPT-5', platform: 'openai', contextWindow: 400000, supportsTools: true, supportsVision: true },
    { id: 'qwen/qwen3-coder-480b-a35b-instruct', displayName: 'Qwen3 Coder 480B', platform: 'nvidia', contextWindow: 262144, supportsTools: true, supportsVision: false },
    { id: '@cf/moonshotai/kimi-k2.6', displayName: 'Kimi K2.6', platform: 'cloudflare', contextWindow: 262144, supportsTools: true, supportsVision: false },
    { id: 'qwen3-coder:480b', displayName: 'Qwen3 Coder 480B', platform: 'ollama', contextWindow: 262144, supportsTools: true, supportsVision: false },
    { id: 'llama-3.3-70b-versatile', displayName: 'Llama 3.3 70B', platform: 'groq', contextWindow: 131072, supportsTools: true, supportsVision: false },
    { id: 'deepseek/deepseek-r1', displayName: 'DeepSeek R1', platform: 'deepseek', contextWindow: 128000, supportsTools: false, supportsVision: false },
    { id: 'mistral-large-latest', displayName: 'Mistral Large', platform: 'mistral', contextWindow: 131072, supportsTools: true, supportsVision: true },
    { id: 'grok-3', displayName: 'Grok 3', platform: 'xai', contextWindow: 131072, supportsTools: true, supportsVision: false },
    { id: 'cohere/command-a', displayName: 'Command A', platform: 'cohere', contextWindow: 256000, supportsTools: true, supportsVision: false },
  ],
}

function formatContextWindow(tokens: number | null): string {
  if (!tokens || tokens <= 0) return '128K ctx'
  if (tokens >= 1_000_000) {
    const m = Math.round((tokens / 1_000_000) * 10) / 10
    return `${m}M ctx`
  }
  return `${Math.round(tokens / 1000)}K ctx`
}

/** Section scaffolding with consistent vertical rhythm and eyebrow label. */
function Section({
  id, kicker, title, subtitle, children,
}: { id: string; kicker: string; title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-24 border-t py-16 sm:py-24">
      <div className="max-w-2xl">
        <p className="text-xs font-semibold uppercase tracking-widest text-emerald-600 dark:text-emerald-400">
          {kicker}
        </p>
        <h2 id={`${id}-title`} className="mt-2.5 text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
          {title}
        </h2>
        {subtitle && (
          <p className="mt-3 text-sm leading-relaxed text-muted-foreground sm:text-base">{subtitle}</p>
        )}
      </div>
      <div className="mt-10">{children}</div>
    </section>
  )
}

/** Numbered onboarding step card. */
function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="spotlight-card flex gap-4 rounded-2xl border bg-card p-5">
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full border border-emerald-500/40 bg-emerald-500/15 text-xs font-semibold text-emerald-600 dark:text-emerald-300"
      >
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        <div className="space-y-2 text-sm text-muted-foreground">{children}</div>
      </div>
    </li>
  )
}

/** Controlled Velocity Hero Routing Simulator wrapped in obsidian optical stage. */
function RoutingSimulator() {
  const { t } = useI18n()
  const [strategy, setStrategy] = useState<StrategyId>('balanced')
  const [simulated429, setSimulated429] = useState(false)

  const route = STRATEGY_ROUTES[strategy]
  const activeTarget = simulated429 ? route.backup : route.primary

  return (
    <div className="cv-optical-frame relative rounded-3xl border p-5 shadow-2xl sm:p-6">
      {/* Subtle Nano Banana optical prism atmosphere */}
      <img
        src="/img/hero-prism.webp"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-28 mix-blend-screen"
      />
      <div className="relative z-10">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-4">
          <div className="flex items-center gap-2">
            <span className="relative flex size-2.5">
              <span
                className={`animate-pulse-ring absolute inline-flex h-full w-full rounded-full ${
                  simulated429 ? 'bg-amber-400' : 'bg-emerald-400'
                }`}
              />
              <span
                className={`relative inline-flex size-2.5 rounded-full ${
                  simulated429 ? 'bg-amber-400' : 'bg-emerald-400'
                }`}
              />
            </span>
            <span className="text-xs font-semibold tracking-tight text-white">{t('landing.sim.badge')}</span>
          </div>
          <span className="rounded-full border border-white/15 bg-white/10 px-2.5 py-0.5 font-mono text-[11px] text-emerald-300">
            {simulated429 ? t('landing.sim.latencyTag') : t('landing.sim.savingsTag')}
          </span>
        </div>

        <p className="mt-4 text-sm font-medium text-white/95">{t('landing.sim.title')}</p>

        <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={t('landing.sim.strategyLabel')}>
          {(
            [
              ['balanced', 'landing.sim.strategyBalanced'],
              ['cost', 'landing.sim.strategyCost'],
              ['fastest', 'landing.sim.strategyFastest'],
              ['smartest', 'landing.sim.strategySmartest'],
            ] as const
          ).map(([id, labelKey]) => (
            <button
              key={id}
              type="button"
              onClick={() => setStrategy(id)}
              className={`rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                strategy === id
                  ? 'border-emerald-400 bg-emerald-400 text-neutral-950 font-semibold'
                  : 'border-white/15 bg-white/5 text-white/75 hover:bg-white/10 hover:text-white'
              }`}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        {/* Animated SVG traffic flow diagram */}
        <div className="mt-5 space-y-3 rounded-2xl border border-white/12 bg-black/55 p-4 backdrop-blur-md">
          <div className="flex items-center justify-between text-xs">
            <span className="font-mono text-white/70">POST /v1/chat/completions</span>
            <span className="rounded-md bg-emerald-500/20 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-300">
              {t('landing.sim.hopCache')}
            </span>
          </div>

          <svg viewBox="0 0 360 56" className="h-14 w-full" aria-hidden="true">
            <path
              d="M 18 28 C 90 28, 120 12, 190 12"
              fill="none"
              stroke={simulated429 ? '#9ca3af' : '#45c580'}
              strokeOpacity={simulated429 ? 0.3 : 0.95}
              strokeWidth="2"
              className={!simulated429 ? 'animate-route-flow' : undefined}
            />
            <path
              d="M 18 28 C 90 28, 120 44, 190 44"
              fill="none"
              stroke={simulated429 ? '#f59e0b' : '#9ca3af'}
              strokeOpacity={simulated429 ? 0.95 : 0.25}
              strokeWidth={simulated429 ? '2.5' : '1.5'}
              className={simulated429 ? 'animate-route-flow' : undefined}
            />
            <circle cx="18" cy="28" r="4" fill="#ffffff" />
            <circle cx="190" cy="12" r="4" fill={simulated429 ? '#ef4444' : '#45c580'} />
            <circle cx="190" cy="44" r="4" fill={simulated429 ? '#45c580' : '#ffffff'} fillOpacity={simulated429 ? 1 : 0.35} />
            <text x="204" y="16" fontSize="10" fill="#ffffff" opacity={simulated429 ? 0.45 : 0.95} fontFamily="monospace">
              {route.primary} {simulated429 ? '· 429' : '· 200 OK'}
            </text>
            <text x="204" y="48" fontSize="10" fill="#ffffff" opacity={simulated429 ? 0.95 : 0.45} fontFamily="monospace">
              {route.backup} {simulated429 ? '· 200 OK' : '· standby'}
            </text>
          </svg>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3 text-xs">
            <div className="min-w-0">
              <span className="text-white/60">
                {simulated429 ? t('landing.sim.hopBackup') : t('landing.sim.hopPrimary')}:{' '}
              </span>
              <code className="font-mono font-medium text-white">{activeTarget}</code>
            </div>
            <span className="font-mono text-[11px] text-emerald-300">
              {simulated429 ? t('landing.sim.cooldowntag') : `${route.latencyMs}ms TTFT`}
            </span>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-white/70">
            {simulated429 ? t('landing.sim.statusFailover') : t('landing.sim.statusHealthy')}
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="border border-white/15 bg-white/10 text-white hover:bg-white/20"
            onClick={() => setSimulated429(prev => !prev)}
          >
            <Zap className="size-3.5 text-amber-300" aria-hidden="true" />
            {simulated429 ? t('landing.sim.reset') : t('landing.sim.simulate429')}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** Public commercial landing page for https://gateway.xlaunch.work. */
export default function LandingPage() {
  const { t, locale, setLocale } = useI18n()
  const themeCtx = useContext(ThemeContext)
  const [scrollProgress, setScrollProgress] = useState(0)
  const [selectedSdk, setSelectedSdk] = useState<SdkClientId>('claude')
  const [copiedSdk, setCopiedSdk] = useState(false)
  const [copiedModelId, setCopiedModelId] = useState<string | null>(null)
  const [volumeM, setVolumeM] = useState<number>(50)
  const [openFaq, setOpenFaq] = useState<number | null>(0)

  // Live catalog explorer state backed by GET /customer-api/catalog.
  const [catalog, setCatalog] = useState<CatalogPayload>(FALLBACK_CATALOG)
  const [modelQuery, setModelQuery] = useState('')
  const [selectedProvider, setSelectedProvider] = useState<string>('all')
  const [requireTools, setRequireTools] = useState(false)
  const [requireVision, setRequireVision] = useState(false)
  const [showAllModels, setShowAllModels] = useState(false)

  useEffect(() => {
    document.title = t('landing.metaTitle')
    return () => {
      document.title = t('landing.metaTitleDefault')
    }
  }, [t])

  useEffect(() => {
    const onScroll = () => {
      const doc = document.documentElement
      const max = Math.max(1, doc.scrollHeight - window.innerHeight)
      setScrollProgress(Math.min(1, Math.max(0, window.scrollY / max)))
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    if (typeof fetch !== 'function') return
    const ctrl = new AbortController()
    fetch('/customer-api/catalog', { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) return null
        return (await res.json()) as Partial<CatalogPayload>
      })
      .then((data) => {
        if (data && Array.isArray(data.models) && data.models.length > 0) {
          setCatalog({
            totalModels: typeof data.totalModels === 'number' ? data.totalModels : data.models.length,
            totalProviders: typeof data.totalProviders === 'number'
              ? data.totalProviders
              : new Set(data.models.map(m => m.platform)).size,
            models: data.models,
          })
        }
      })
      .catch(() => {
        // Fallback catalog remains visible cleanly in tests or offline state.
      })
    return () => ctrl.abort()
  }, [])

  const providerTabs = useMemo(() => {
    const counts = new Map<string, number>()
    for (const m of catalog.models) {
      counts.set(m.platform, (counts.get(m.platform) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([name]) => name)
  }, [catalog.models])

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase()
    return catalog.models.filter((m) => {
      if (selectedProvider !== 'all' && m.platform !== selectedProvider) return false
      if (requireTools && !m.supportsTools) return false
      if (requireVision && !m.supportsVision) return false
      if (q && !m.id.toLowerCase().includes(q) && !m.displayName.toLowerCase().includes(q) && !m.platform.toLowerCase().includes(q)) {
        return false
      }
      return true
    })
  }, [catalog.models, modelQuery, selectedProvider, requireTools, requireVision])

  const visibleModels = showAllModels ? filteredModels : filteredModels.slice(0, 12)

  const handleToggleTheme = () => {
    if (themeCtx) {
      themeCtx.setTheme(themeCtx.resolvedDark ? 'light' : 'dark')
      return
    }
    document.documentElement.classList.toggle('dark')
  }

  const isDark = themeCtx ? themeCtx.resolvedDark : false
  const snippet = SDK_SNIPPETS[selectedSdk]
  const estimatedUsd = volumeM * 2

  const handleCopySnippet = () => {
    void copyText(snippet.code).then((ok) => {
      if (!ok) {
        toast.error(t('common.copyFailed'))
        return
      }
      setCopiedSdk(true)
      setTimeout(() => setCopiedSdk(false), 1800)
    })
  }

  const handleCopyModelId = (id: string) => {
    void copyText(id).then((ok) => {
      if (!ok) {
        toast.error(t('common.copyFailed'))
        return
      }
      setCopiedModelId(id)
      setTimeout(() => setCopiedModelId(null), 1600)
    })
  }

  const faqs = [
    { q: t('landing.faq.q1'), a: t('landing.faq.a1') },
    { q: t('landing.faq.q2'), a: t('landing.faq.a2') },
    { q: t('landing.faq.q3'), a: t('landing.faq.a3') },
    { q: t('landing.faq.q4'), a: t('landing.faq.a4') },
  ]

  return (
    <div className="flex min-h-screen flex-col bg-background">
      {/* Scroll telemetry rail */}
      <div
        aria-hidden="true"
        className="cv-progress-rail"
        style={{ transform: `scaleX(${scrollProgress})` }}
      />

      {/* Sticky glass header with product navigation & direct $5 starter credit funnel */}
      <header className="sticky top-0 z-40 border-b bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center gap-3 px-4 sm:px-6">
          <Link to="/" className="flex items-center gap-2.5 transition-opacity hover:opacity-80">
            <span className="relative flex size-2.5 items-center justify-center">
              <span className="inline-block size-2.5 rounded-full bg-emerald-500" />
            </span>
            <span className="text-sm font-semibold tracking-tight">Xlaunch Gateway</span>
          </Link>

          <nav aria-label={t('landing.nav.label')} className="ms-4 hidden items-center gap-1 md:flex">
            <DropdownMenu>
              <DropdownMenuTrigger className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
                {t('landing.nav.product')}
                <ChevronDown className="size-3.5" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64 p-1.5">
                <DropdownMenuItem onClick={() => document.getElementById('models')?.scrollIntoView({ behavior: 'smooth' })}>
                  <Server className="size-4 text-muted-foreground" />
                  <div>
                    <p className="text-xs font-medium">{t('landing.nav.models')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('landing.nav.modelsDesc')}</p>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => document.getElementById('features')?.scrollIntoView({ behavior: 'smooth' })}>
                  <Layers className="size-4 text-muted-foreground" />
                  <div>
                    <p className="text-xs font-medium">{t('landing.nav.features')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('landing.nav.featuresDesc')}</p>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => document.getElementById('interactive-sdk')?.scrollIntoView({ behavior: 'smooth' })}>
                  <Terminal className="size-4 text-muted-foreground" />
                  <div>
                    <p className="text-xs font-medium">{t('landing.nav.sdk')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('landing.nav.sdkDesc')}</p>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => document.getElementById('pricing')?.scrollIntoView({ behavior: 'smooth' })}>
                  <Coins className="size-4 text-muted-foreground" />
                  <div>
                    <p className="text-xs font-medium">{t('landing.nav.pricing')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('landing.nav.pricingDesc')}</p>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => document.getElementById('faq')?.scrollIntoView({ behavior: 'smooth' })}>
                  <BookOpen className="size-4 text-muted-foreground" />
                  <div>
                    <p className="text-xs font-medium">{t('landing.nav.faq')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('landing.nav.faqDesc')}</p>
                  </div>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu>
              <DropdownMenuTrigger className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
                {t('landing.nav.developers')}
                <ChevronDown className="size-3.5" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64 p-1.5">
                <a href={API_DOCS_URL} className="block rounded-md px-2 py-1.5 hover:bg-accent">
                  <p className="text-xs font-medium">{t('landing.nav.apiDocs')}</p>
                  <p className="text-[11px] text-muted-foreground">{t('landing.nav.apiDocsDesc')}</p>
                </a>
                <DropdownMenuItem onClick={() => document.getElementById('how')?.scrollIntoView({ behavior: 'smooth' })}>
                  <Zap className="size-4 text-muted-foreground" />
                  <div>
                    <p className="text-xs font-medium">{t('landing.nav.howItWorks')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('landing.nav.howItWorksDesc')}</p>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <a
                  href={HARNESS_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center justify-between rounded-md px-2 py-1.5 text-xs font-medium hover:bg-accent"
                >
                  <div>
                    <p>{t('landing.nav.harness')}</p>
                    <p className="text-[11px] font-normal text-muted-foreground">{t('landing.nav.harnessDesc')}</p>
                  </div>
                  <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
                </a>
              </DropdownMenuContent>
            </DropdownMenu>

            <a
              href="#models"
              className="rounded-lg px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              {t('landing.nav.models')}
            </a>

            <a
              href="#pricing"
              className="rounded-lg px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              {t('landing.pricing.kicker')}
            </a>
          </nav>

          <div className="ms-auto flex items-center gap-1.5">
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={t('landing.nav.language')}
                className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'gap-1 px-2 text-xs' })}
              >
                <Globe className="size-3.5" aria-hidden="true" />
                <span>{LOCALE_LABELS[locale as Locale] ?? locale.toUpperCase()}</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-28">
                {(['en', 'fr', 'es'] as const).map(code => (
                  <DropdownMenuItem key={code} onClick={() => setLocale(code)}>
                    <span>{LOCALE_LABELS[code]}</span>
                    {locale === code && <Check className="ms-auto size-3.5" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={handleToggleTheme}
              aria-label={t('landing.nav.themeToggle')}
            >
              {isDark ? <Sun className="size-4" aria-hidden="true" /> : <Moon className="size-4" aria-hidden="true" />}
            </Button>

            <Link to="/portal" className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
              {t('landing.nav.signIn')}
            </Link>

            <Link
              to="/portal/signup"
              className={buttonVariants({
                size: 'sm',
                className: 'cta-shimmer hidden bg-emerald-600 text-white hover:bg-emerald-500 sm:inline-flex',
              })}
            >
              {t('landing.nav.getStarted')}
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 sm:px-6">
        {/* Hero: Controlled Velocity stage + Live Routing Simulator */}
        <section
          aria-labelledby="landing-hero-title"
          className="relative -mx-4 overflow-hidden px-4 py-14 sm:-mx-6 sm:px-6 sm:py-20"
        >
          <div
            aria-hidden="true"
            className="bg-grid-pattern pointer-events-none absolute inset-0 -z-10 [mask-image:radial-gradient(ellipse_at_top,black_30%,transparent_75%)] opacity-70"
          />
          <div className="grid items-center gap-10 lg:grid-cols-12 lg:gap-12">
            <div className="animate-fade-up lg:col-span-6">
              <Badge variant="outline" className="cv-eyebrow-pill mb-5 gap-1.5 rounded-full px-3 py-1 text-xs">
                <Sparkles className="size-3 text-emerald-500" aria-hidden="true" />
                {t('landing.hero.badge')}
              </Badge>

              <h1
                id="landing-hero-title"
                className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl lg:text-[3.15rem] lg:leading-[1.08]"
              >
                {t('landing.hero.title')}
              </h1>

              <p className="mt-5 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
                {t('landing.hero.subtitle')}
              </p>

              <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
                <Link
                  to="/portal/signup"
                  className={buttonVariants({
                    size: 'lg',
                    className: 'cta-shimmer h-11 bg-emerald-600 px-6 text-base text-white shadow-sm hover:bg-emerald-500',
                  })}
                >
                  {t('landing.hero.ctaPrimary')}
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
                <a
                  href="#models"
                  className={buttonVariants({ variant: 'outline', size: 'lg', className: 'h-11 px-5 text-base' })}
                >
                  {t('landing.hero.ctaBrowseModels')}
                </a>
                <a
                  href={API_DOCS_URL}
                  className={buttonVariants({ variant: 'ghost', size: 'lg', className: 'h-11 px-4 text-sm' })}
                >
                  {t('landing.hero.ctaSecondary')}
                  <ArrowUpRight className="size-4" aria-hidden="true" />
                </a>
              </div>

              <p className="mt-4 text-xs text-muted-foreground">
                {t('landing.hero.trustLine')}
              </p>

              <ul className="mt-7 flex flex-wrap gap-2" aria-label={t('landing.formats.label')}>
                {WIRE_FORMATS.map((key) => (
                  <li key={key}>
                    <Badge variant="secondary" className="rounded-lg px-2.5 py-1 text-xs font-medium">
                      {t(key)}
                    </Badge>
                  </li>
                ))}
              </ul>

              <p className="mt-4 text-sm text-muted-foreground">
                <a
                  href={HARNESS_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-foreground underline decoration-muted-foreground/40 underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  {t('landing.formats.harnessLink')}
                  <ArrowUpRight className="ms-1 inline size-3.5 align-[-2px]" aria-hidden="true" />
                </a>
              </p>
            </div>

            <div className="animate-fade-up lg:col-span-6">
              <RoutingSimulator />
            </div>
          </div>

          {/* Quantified Proof Metrics Strip */}
          <div className="mt-14 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { val: String(catalog.totalModels), label: t('landing.metrics.modelsLabel'), icon: Server },
              { val: `${catalog.totalProviders}+`, label: t('landing.metrics.providersLabel'), icon: Braces },
              { val: '$5', label: t('landing.metrics.starterLabel'), icon: Sparkles },
              { val: t('landing.metrics.overheadVal'), label: t('landing.metrics.overheadLabel'), icon: Activity },
            ].map((item) => (
              <div key={item.label} className="spotlight-card rounded-2xl border bg-card/80 p-4 sm:p-5">
                <div className="flex items-center justify-between">
                  <span className="text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl">{item.val}</span>
                  <item.icon className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">{item.label}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Live Model Catalog Explorer backed by GET /customer-api/catalog */}
        <Section
          id="models"
          kicker={t('landing.models.kicker')}
          title={t('landing.models.title')}
          subtitle={t('landing.models.subtitle')}
        >
          <div className="rounded-3xl border bg-card p-5 shadow-xs sm:p-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="relative flex-1 sm:max-w-sm">
                <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input
                  type="search"
                  value={modelQuery}
                  onChange={(e) => setModelQuery(e.target.value)}
                  placeholder={t('landing.models.searchPlaceholder')}
                  aria-label={t('landing.models.searchPlaceholder')}
                  className="ps-9"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={requireTools ? 'default' : 'outline'}
                  onClick={() => setRequireTools(v => !v)}
                  className="gap-1.5 text-xs"
                >
                  <Wrench className="size-3.5" aria-hidden="true" />
                  {t('landing.models.filterTools')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={requireVision ? 'default' : 'outline'}
                  onClick={() => setRequireVision(v => !v)}
                  className="gap-1.5 text-xs"
                >
                  <Eye className="size-3.5" aria-hidden="true" />
                  {t('landing.models.filterVision')}
                </Button>
                <span className="font-mono text-xs text-muted-foreground">
                  {filteredModels.length} / {catalog.totalModels}
                </span>
              </div>
            </div>

            <div className="mt-4 flex flex-wrap gap-1.5" role="group" aria-label={t('landing.models.providerFilterLabel')}>
              <button
                type="button"
                onClick={() => setSelectedProvider('all')}
                className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                  selectedProvider === 'all'
                    ? 'border-foreground bg-foreground text-background'
                    : 'bg-muted/50 text-muted-foreground hover:text-foreground'
                }`}
              >
                {t('landing.models.filterAll')}
              </button>
              {providerTabs.map((provider) => (
                <button
                  key={provider}
                  type="button"
                  onClick={() => setSelectedProvider(provider)}
                  className={`rounded-lg border px-2.5 py-1 font-mono text-xs transition-colors ${
                    selectedProvider === provider
                      ? 'border-foreground bg-foreground text-background font-medium'
                      : 'bg-muted/50 text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {provider}
                </button>
              ))}
            </div>

            {visibleModels.length === 0 ? (
              <div className="mt-6 rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">
                {t('landing.models.empty')}
              </div>
            ) : (
              <ul className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {visibleModels.map((model) => (
                  <li
                    key={`${model.platform}:${model.id}`}
                    className="spotlight-card flex flex-col justify-between rounded-2xl border bg-background/70 p-4"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-sm font-semibold leading-snug">{model.displayName}</h3>
                        <Badge variant="outline" className="shrink-0 font-mono text-[10px] uppercase">
                          {model.platform}
                        </Badge>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopyModelId(model.id)}
                        title={model.id}
                        className="mt-2 flex w-full items-center justify-between gap-1.5 rounded-lg border bg-muted/50 px-2.5 py-1 text-left font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                      >
                        <span className="truncate">{model.id}</span>
                        {copiedModelId === model.id ? (
                          <Check className="size-3 shrink-0 text-emerald-500" aria-hidden="true" />
                        ) : (
                          <Copy className="size-3 shrink-0" aria-hidden="true" />
                        )}
                      </button>
                    </div>

                    <div className="mt-3.5 flex items-center justify-between gap-2 border-t pt-3 text-[11px]">
                      <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                        <span className="font-mono">{formatContextWindow(model.contextWindow)}</span>
                        {model.supportsTools && (
                          <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                            {t('landing.models.badgeTools')}
                          </Badge>
                        )}
                        {model.supportsVision && (
                          <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                            {t('landing.models.badgeVision')}
                          </Badge>
                        )}
                      </div>
                      <Link
                        to="/portal/signup"
                        className="inline-flex shrink-0 items-center gap-1 font-medium text-emerald-600 hover:underline dark:text-emerald-400"
                      >
                        {t('landing.models.useCta')}
                        <ArrowRight className="size-3" aria-hidden="true" />
                      </Link>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {filteredModels.length > 12 && (
              <div className="mt-5 flex justify-center">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowAllModels(v => !v)}
                >
                  {showAllModels
                    ? t('landing.models.showLess')
                    : t('landing.models.showAll', { count: String(filteredModels.length) })}
                </Button>
              </div>
            )}
          </div>
        </Section>

        {/* Interactive Drop-in SDK Switcher */}
        <Section
          id="interactive-sdk"
          kicker={t('landing.sdk.kicker')}
          title={t('landing.sdk.title')}
          subtitle={t('landing.sdk.subtitle')}
        >
          <div className="overflow-hidden rounded-3xl border bg-card shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/40 px-4 py-3 sm:px-5">
              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={t('landing.sdk.title')}>
                {(Object.keys(SDK_SNIPPETS) as SdkClientId[]).map(id => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={selectedSdk === id}
                    onClick={() => setSelectedSdk(id)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                      selectedSdk === id
                        ? 'bg-foreground text-background shadow-xs'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                    }`}
                  >
                    {SDK_SNIPPETS[id].label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <code className="hidden rounded-md bg-muted px-2 py-1 font-mono text-[11px] text-muted-foreground sm:inline">
                  {snippet.endpoint}
                </code>
                <Button type="button" variant="outline" size="xs" onClick={handleCopySnippet}>
                  {copiedSdk ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                  {copiedSdk ? t('landing.sdk.copied') : t('landing.sdk.copy')}
                </Button>
              </div>
            </div>
            <pre className="overflow-x-auto p-5 font-mono text-xs leading-relaxed text-foreground sm:p-6 sm:text-[13px]">
              <code>{snippet.code}</code>
            </pre>
          </div>
        </Section>

        {/* Spotlight Bento Feature Grid */}
        <Section id="features" kicker={t('landing.features.kicker')} title={t('landing.features.title')}>
          <ul className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            {FEATURES.map((feature) => (
              <li
                key={feature.id}
                className="spotlight-card flex flex-col rounded-2xl border bg-card p-5 text-sm"
              >
                <div className="flex items-center justify-between">
                  <span className="flex size-9 items-center justify-center rounded-xl border bg-muted/60">
                    <feature.icon className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  </span>
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {feature.tag}
                  </Badge>
                </div>
                <h3 className="mt-4 font-semibold">{t(feature.titleKey)}</h3>
                <p className="mt-1.5 leading-relaxed text-muted-foreground">{t(feature.descKey)}</p>
              </li>
            ))}
          </ul>
        </Section>

        {/* 60-Second Cloud Onboarding + Command Console Stage */}
        <Section id="how" kicker={t('landing.how.kicker')} title={t('landing.how.title')}>
          <div className="grid items-stretch gap-6 lg:grid-cols-12">
            <ol className="space-y-4 lg:col-span-6">
              <Step n={1} title={t('landing.how.hostedStep1Title')}>
                <p>{t('landing.how.hostedStep1Desc')}</p>
              </Step>
              <Step n={2} title={t('landing.how.hostedStep2Title')}>
                <p>{t('landing.how.hostedStep2Desc')}</p>
                <code className="block overflow-x-auto rounded-xl border bg-muted/70 px-3.5 py-2 font-mono text-xs text-foreground">
                  POST /v1/chat/completions — Bearer xlaunch-your-api-key
                </code>
              </Step>
              <Step n={3} title={t('landing.how.hostedStep3Title')}>
                <p>{t('landing.how.hostedStep3Desc')}</p>
                <code className="block overflow-x-auto rounded-xl border bg-muted/70 px-3.5 py-2 font-mono text-xs text-foreground">
                  NOWPayments (300+ Coins) · Base/ETH USDC · SUI
                </code>
              </Step>
            </ol>

            <div className="cv-optical-frame flex flex-col justify-between rounded-3xl border p-6 shadow-xl lg:col-span-6">
              <img
                src="/img/command-console.webp"
                alt="Xlaunch Gateway telemetry console and multi-provider routing mesh"
                className="aspect-[16/9] w-full rounded-2xl border border-white/10 object-cover"
              />
              <div className="mt-5 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="text-sm font-semibold text-white">{t('landing.how.consoleTitle')}</p>
                  <p className="mt-1 text-xs text-white/70">{t('landing.how.consoleDesc')}</p>
                </div>
                <Link
                  to="/portal/signup"
                  className={buttonVariants({
                    size: 'lg',
                    className: 'cta-shimmer shrink-0 bg-emerald-500 text-neutral-950 hover:bg-emerald-400',
                  })}
                >
                  {t('landing.hero.ctaPrimary')}
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              </div>
            </div>
          </div>
        </Section>

        {/* Pure Usage-Metered Pricing + Interactive Spend Estimator (Zero Licenses, Zero Seat Tax) */}
        <Section id="pricing" kicker={t('landing.pricing.kicker')} title={t('landing.pricing.title')}>
          <div className="grid gap-5 lg:grid-cols-3">
            {/* Tier 1: $5 Free Starter Credit */}
            <div className="spotlight-card flex flex-col rounded-3xl border bg-card p-6 sm:p-7">
              <p className="text-sm font-semibold text-muted-foreground">{t('landing.pricing.starterTitle')}</p>
              <p className="mt-4 text-4xl font-semibold tracking-tight">
                {t('landing.pricing.starterPrice')}
                <span className="ms-2 text-base font-normal text-muted-foreground">
                  {t('landing.pricing.starterPriceNote')}
                </span>
              </p>
              <p className="mt-3 text-sm text-muted-foreground">{t('landing.pricing.starterDesc')}</p>
              <ul className="mt-6 flex-1 space-y-3 text-sm text-muted-foreground">
                <li className="flex gap-2.5">
                  <Sparkles className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.starterBullet1')}
                </li>
                <li className="flex gap-2.5">
                  <Braces className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.starterBullet2')}
                </li>
                <li className="flex gap-2.5">
                  <KeyRound className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.starterBullet3')}
                </li>
              </ul>
              <Link
                to="/portal/signup"
                className={buttonVariants({ variant: 'outline', size: 'lg', className: 'mt-8 h-11 w-full text-sm' })}
              >
                {t('landing.pricing.starterCta')}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </div>

            {/* Tier 2: Featured Pay-As-You-Go Gateway Credits */}
            <div className="spotlight-card relative flex flex-col rounded-3xl border-2 border-emerald-500/80 bg-card p-6 shadow-md sm:p-7">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold">{t('landing.pricing.paygTitle')}</p>
                <Badge className="gap-1 bg-emerald-600 text-white hover:bg-emerald-600">
                  <Coins className="size-3" aria-hidden="true" />
                  {t('landing.pricing.paygBadge')}
                </Badge>
              </div>
              <p className="mt-4 text-4xl font-semibold tracking-tight">
                {t('landing.pricing.paygPrice')}
                <span className="ms-2 text-base font-normal text-muted-foreground">
                  {t('landing.pricing.paygPriceNote')}
                </span>
              </p>
              <p className="mt-3 text-sm text-muted-foreground">{t('landing.pricing.paygDesc')}</p>
              <ul className="mt-6 flex-1 space-y-3 text-sm text-muted-foreground">
                <li className="flex gap-2.5">
                  <FlaskConical className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.paygBullet1')}
                </li>
                <li className="flex gap-2.5">
                  <Coins className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.paygBullet2')}
                </li>
                <li className="flex gap-2.5">
                  <Zap className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.paygBullet3')}
                </li>
              </ul>
              <Link
                to="/portal/signup"
                className={buttonVariants({
                  size: 'lg',
                  className: 'cta-shimmer mt-8 h-11 w-full bg-emerald-600 text-sm text-white hover:bg-emerald-500',
                })}
              >
                {t('landing.pricing.paygCta')}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </div>

            {/* Tier 3: Scale & High-Volume Credit Pools (Zero License Fee, Zero Seat Caps) */}
            <div className="spotlight-card flex flex-col rounded-3xl border bg-card p-6 sm:p-7">
              <p className="text-sm font-semibold text-muted-foreground">{t('landing.pricing.scaleTitle')}</p>
              <p className="mt-4 text-4xl font-semibold tracking-tight">
                {t('landing.pricing.scalePrice')}
                <span className="ms-2 text-base font-normal text-muted-foreground">
                  {t('landing.pricing.scalePriceNote')}
                </span>
              </p>
              <p className="mt-3 text-sm text-muted-foreground">{t('landing.pricing.scaleDesc')}</p>
              <ul className="mt-6 flex-1 space-y-3 text-sm text-muted-foreground">
                <li className="flex gap-2.5">
                  <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.scaleBullet1')}
                </li>
                <li className="flex gap-2.5">
                  <KeyRound className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.scaleBullet2')}
                </li>
                <li className="flex gap-2.5">
                  <Server className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.scaleBullet3')}
                </li>
              </ul>
              <Link
                to="/portal/signup"
                className={buttonVariants({ variant: 'outline', size: 'lg', className: 'mt-8 h-11 w-full text-sm' })}
              >
                {t('landing.pricing.scaleCta')}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </div>
          </div>

          {/* Interactive Monthly Spend Estimator */}
          <div className="mt-6 rounded-3xl border bg-muted/30 p-6 sm:p-8">
            <div className="flex flex-col gap-6 md:flex-row md:items-center md:justify-between">
              <div className="max-w-md space-y-1.5">
                <h3 className="text-base font-semibold">{t('landing.pricing.estTitle')}</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">{t('landing.pricing.estSubtitle')}</p>
                <div className="flex flex-wrap items-center gap-2 pt-3">
                  <span className="text-xs font-medium text-muted-foreground">{t('landing.pricing.estTokensLabel')}:</span>
                  {VOLUME_PRESETS.map(preset => (
                    <button
                      key={preset.tokensM}
                      type="button"
                      onClick={() => setVolumeM(preset.tokensM)}
                      className={`rounded-lg border px-3 py-1 text-xs font-medium transition-colors ${
                        volumeM === preset.tokensM
                          ? 'border-foreground bg-foreground text-background'
                          : 'bg-card text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="rounded-2xl border bg-card px-6 py-4 text-left md:text-right">
                <p className="text-xs text-muted-foreground">{t('landing.pricing.estGatewayCost')}</p>
                <p className="mt-1 text-3xl font-semibold tracking-tight tabular-nums">${estimatedUsd}/mo</p>
                <p className="mt-1 text-xs text-emerald-600 dark:text-emerald-400">
                  {t('landing.pricing.estSeatCompare')}
                </p>
              </div>
            </div>
          </div>
        </Section>

        {/* Interactive FAQ Accordion */}
        <Section id="faq" kicker={t('landing.faq.kicker')} title={t('landing.faq.title')}>
          <div className="max-w-3xl divide-y rounded-3xl border bg-card">
            {faqs.map((item, idx) => {
              const isOpen = openFaq === idx
              return (
                <div key={item.q}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setOpenFaq(isOpen ? null : idx)}
                    className="flex w-full items-center justify-between gap-4 px-6 py-4 text-left text-sm font-medium transition-colors hover:bg-muted/40"
                  >
                    <span>{item.q}</span>
                    <ChevronDown
                      className={`size-4 shrink-0 text-muted-foreground transition-transform duration-200 ${
                        isOpen ? 'rotate-180' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>
                  {isOpen && (
                    <div className="px-6 pb-5 text-sm leading-relaxed text-muted-foreground">
                      {item.a}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </Section>

        {/* Panoramic Controlled-Velocity Closing Conversion Banner */}
        <section className="cv-optical-frame relative mb-16 rounded-3xl border px-6 py-12 shadow-2xl sm:px-10 sm:py-16">
          <img
            src="/img/optical-gate.webp"
            alt=""
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-35 mix-blend-screen"
          />
          <div className="relative z-10 flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
            <div className="max-w-2xl">
              <h2 className="text-2xl font-semibold tracking-tight text-balance text-white sm:text-3xl">
                {t('landing.bottomCta.title')}
              </h2>
              <p className="mt-2.5 text-sm text-white/80 sm:text-base">
                {t('landing.bottomCta.subtitle')}
              </p>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <Link
                to="/portal/signup"
                className={buttonVariants({
                  size: 'lg',
                  className: 'cta-shimmer h-11 bg-emerald-500 px-6 text-base font-semibold text-neutral-950 hover:bg-emerald-400',
                })}
              >
                {t('landing.bottomCta.primary')}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
              <Link
                to="/portal"
                className="inline-flex h-11 items-center justify-center rounded-lg border border-white/25 bg-black/30 px-5 text-sm font-medium text-white backdrop-blur-sm transition-colors hover:bg-white/10"
              >
                {t('landing.bottomCta.secondary')}
              </Link>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t bg-muted/20">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:items-center sm:px-6">
          <p>
            © 2026 Northlatch Labs LLC · {t('landing.footer.tagline')}
          </p>
          <nav aria-label={t('landing.footer.navLabel')} className="flex flex-wrap items-center gap-5 sm:ms-auto">
            <a
              href={API_DOCS_URL}
              className="transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t('landing.footer.apiDocs')}
            </a>
            <a
              href="#models"
              className="transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t('landing.nav.models')}
            </a>
            <a
              href={HARNESS_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t('landing.footer.harness')}
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
            <Link
              to="/portal"
              className="transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t('landing.nav.signIn')}
            </Link>
            <Link
              to="/portal/signup"
              className="font-medium text-emerald-600 transition-colors hover:text-emerald-500 dark:text-emerald-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t('landing.footer.createAccount')}
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  )
}
