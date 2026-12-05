import { useContext, useEffect, useState } from 'react'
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
  Cpu,
  Database,
  FileText,
  FlaskConical,
  Globe,
  KeyRound,
  Layers,
  Moon,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Sun,
  Terminal,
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
import { SegmentedControl } from '@/components/ui/segmented-control'
import { copyText } from '@/lib/clipboard'
import { toast } from '@/lib/toast'
import { useI18n } from '@/i18n'
import type { Locale } from '@/i18n/locale-config'
import { ThemeContext } from '@/theme-context'

// The public landing page: the primary conversion surface for Xlaunch Gateway.
// Lazy-loaded by App.tsx so marketing chunks stay isolated from the operator
// dashboard. Every visible prose string routes through i18n keys so en/fr/es
// stay in full parity.

const GITHUB_URL = 'https://github.com/Northlatch-Labs-LLC/xlaunch-gateway'
const API_DOCS_URL = '/v1/docs'
const INTEGRATION_GUIDES_URL = `${GITHUB_URL}/tree/main/docs/integrations`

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
  { id: 'analytics', icon: BarChart3, titleKey: 'landing.features.analytics.title', descKey: 'landing.features.analytics.desc', tag: 'live telemetry' },
  { id: 'selfhosted', icon: Server, titleKey: 'landing.features.selfhosted.title', descKey: 'landing.features.selfhosted.desc', tag: '1 container' },
  { id: 'license', icon: ShieldCheck, titleKey: 'landing.features.license.title', descKey: 'landing.features.license.desc', tag: 'enterprise' },
]

type StrategyId = 'balanced' | 'fastest' | 'smartest' | 'free'

const STRATEGY_ROUTES: Record<StrategyId, { primary: string; backup: string; latencyMs: number; failoverMs: number }> = {
  balanced: { primary: 'groq/llama-3.3-70b', backup: 'openrouter/claude-sonnet-4', latencyMs: 185, failoverMs: 12 },
  fastest: { primary: 'cerebras/qwen-3-32b', backup: 'groq/llama-3.3-70b', latencyMs: 92, failoverMs: 9 },
  smartest: { primary: 'anthropic/claude-opus-4', backup: 'openai/gpt-5', latencyMs: 410, failoverMs: 14 },
  free: { primary: 'nvidia/nemotron-ultra', backup: 'google/gemini-2.5-flash', latencyMs: 240, failoverMs: 11 },
}

type SdkClientId = 'claude' | 'cursor' | 'codex' | 'openai' | 'gemini' | 'curl'

const SDK_SNIPPETS: Record<SdkClientId, { label: string; endpoint: string; code: string }> = {
  claude: {
    label: 'Claude Code',
    endpoint: '/v1/messages',
    code: `export ANTHROPIC_BASE_URL="https://gateway.xlaunch.work/v1"
export ANTHROPIC_AUTH_TOKEN="xlaunch-your-unified-key"
claude "Audit this repository for race conditions"`,
  },
  cursor: {
    label: 'Cursor',
    endpoint: '/v1/chat/completions',
    code: `// Settings → Models → Override OpenAI Base URL
{
  "baseUrl": "https://gateway.xlaunch.work/v1",
  "apiKey": "xlaunch-your-unified-key",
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
  gemini: {
    label: 'Gemini CLI',
    endpoint: '/v1beta/models/*:generateContent',
    code: `export GEMINI_API_BASE_URL="https://gateway.xlaunch.work/v1beta"
export GEMINI_API_KEY="xlaunch-your-unified-key"
gemini -p "Summarize today's deploy logs"`,
  },
  curl: {
    label: 'cURL',
    endpoint: '/v1/chat/completions',
    code: `curl https://gateway.xlaunch.work/v1/chat/completions \\
  -H "Authorization: Bearer xlaunch-your-unified-key" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'`,
  },
}

const VOLUME_PRESETS = [
  { tokensM: 1, label: '1M' },
  { tokensM: 10, label: '10M' },
  { tokensM: 50, label: '50M' },
  { tokensM: 250, label: '250M' },
] as const

const LOCALE_LABELS: Record<Locale, string> = {
  en: 'EN',
  fr: 'FR',
  es: 'ES',
}

/** Terminal-styled code chip; commands stay literal across all locales. */
function CodeChip({ children }: { children: string }) {
  return (
    <code className="block overflow-x-auto rounded-xl border bg-muted/70 px-3.5 py-2.5 font-mono text-xs text-foreground">
      {children}
    </code>
  )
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
        className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full border bg-primary text-xs font-semibold text-primary-foreground"
      >
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-2.5">
        <h3 className="text-sm font-semibold">{title}</h3>
        <div className="space-y-2 text-sm text-muted-foreground">{children}</div>
      </div>
    </li>
  )
}

/** Interactive hero routing & failover simulator card. */
function RoutingSimulator() {
  const { t } = useI18n()
  const [strategy, setStrategy] = useState<StrategyId>('balanced')
  const [simulated429, setSimulated429] = useState(false)

  const route = STRATEGY_ROUTES[strategy]
  const activeTarget = simulated429 ? route.backup : route.primary

  return (
    <div className="glass-panel relative overflow-hidden rounded-3xl border p-5 shadow-xl sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-4">
        <div className="flex items-center gap-2">
          <span className="relative flex size-2.5">
            <span
              className={`animate-pulse-ring absolute inline-flex h-full w-full rounded-full ${
                simulated429 ? 'bg-amber-500' : 'bg-emerald-500'
              }`}
            />
            <span
              className={`relative inline-flex size-2.5 rounded-full ${
                simulated429 ? 'bg-amber-500' : 'bg-emerald-500'
              }`}
            />
          </span>
          <span className="text-xs font-semibold tracking-tight">{t('landing.sim.badge')}</span>
        </div>
        <Badge variant={simulated429 ? 'outline' : 'secondary'} className="font-mono text-[11px]">
          {simulated429 ? t('landing.sim.latencyTag') : t('landing.sim.savingsTag')}
        </Badge>
      </div>

      <p className="mt-4 text-sm font-medium">{t('landing.sim.title')}</p>

      <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={t('landing.sim.strategyLabel')}>
        {(
          [
            ['balanced', 'landing.sim.strategyBalanced'],
            ['fastest', 'landing.sim.strategyFastest'],
            ['smartest', 'landing.sim.strategySmartest'],
            ['free', 'landing.sim.strategyFree'],
          ] as const
        ).map(([id, labelKey]) => (
          <button
            key={id}
            type="button"
            onClick={() => setStrategy(id)}
            className={`rounded-lg border px-2.5 py-1 text-xs transition-colors ${
              strategy === id
                ? 'border-foreground bg-foreground text-background font-medium'
                : 'border-border bg-muted/50 text-muted-foreground hover:text-foreground'
            }`}
          >
            {t(labelKey)}
          </button>
        ))}
      </div>

      {/* Animated SVG traffic flow diagram */}
      <div className="mt-5 rounded-2xl border bg-muted/40 p-4 space-y-3">
        <div className="flex items-center justify-between text-xs">
          <span className="font-mono text-muted-foreground">POST /v1/chat/completions</span>
          <span className="rounded-md bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
            {t('landing.sim.hopCache')}
          </span>
        </div>

        <svg viewBox="0 0 360 56" className="h-14 w-full" aria-hidden="true">
          <path
            d="M 18 28 C 90 28, 120 12, 190 12"
            fill="none"
            stroke={simulated429 ? 'currentColor' : '#10b981'}
            strokeOpacity={simulated429 ? 0.25 : 0.9}
            strokeWidth="2"
            className={!simulated429 ? 'animate-route-flow' : undefined}
          />
          <path
            d="M 18 28 C 90 28, 120 44, 190 44"
            fill="none"
            stroke={simulated429 ? '#f59e0b' : 'currentColor'}
            strokeOpacity={simulated429 ? 0.95 : 0.2}
            strokeWidth={simulated429 ? '2.5' : '1.5'}
            className={simulated429 ? 'animate-route-flow' : undefined}
          />
          <circle cx="18" cy="28" r="4" fill="currentColor" />
          <circle cx="190" cy="12" r="4" fill={simulated429 ? '#ef4444' : '#10b981'} />
          <circle cx="190" cy="44" r="4" fill={simulated429 ? '#10b981' : 'currentColor'} fillOpacity={simulated429 ? 1 : 0.3} />
          <text x="204" y="16" fontSize="10" fill="currentColor" opacity={simulated429 ? 0.45 : 0.95} fontFamily="monospace">
            {route.primary} {simulated429 ? '· 429' : '· 200 OK'}
          </text>
          <text x="204" y="48" fontSize="10" fill="currentColor" opacity={simulated429 ? 0.95 : 0.45} fontFamily="monospace">
            {route.backup} {simulated429 ? '· 200 OK' : '· standby'}
          </text>
        </svg>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs">
          <div className="min-w-0">
            <span className="text-muted-foreground">
              {simulated429 ? t('landing.sim.hopBackup') : t('landing.sim.hopPrimary')}:{' '}
            </span>
            <code className="font-mono font-medium text-foreground">{activeTarget}</code>
          </div>
          <span className="font-mono text-[11px] text-muted-foreground">
            {simulated429 ? t('landing.sim.cooldowntag') : `${route.latencyMs}ms TTFT`}
          </span>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {simulated429 ? t('landing.sim.statusFailover') : t('landing.sim.statusHealthy')}
        </p>
        <Button
          type="button"
          size="sm"
          variant={simulated429 ? 'outline' : 'secondary'}
          onClick={() => setSimulated429(prev => !prev)}
        >
          <Zap className="size-3.5" aria-hidden="true" />
          {simulated429 ? t('landing.sim.reset') : t('landing.sim.simulate429')}
        </Button>
      </div>
    </div>
  )
}

/** The redesigned conversion-focused public marketing landing page. */
export default function LandingPage() {
  const { t, locale, setLocale } = useI18n()
  const themeCtx = useContext(ThemeContext)
  const [selectedSdk, setSelectedSdk] = useState<SdkClientId>('claude')
  const [copiedSdk, setCopiedSdk] = useState(false)
  const [deployMode, setDeployMode] = useState<'hosted' | 'selfhost'>('hosted')
  const [volumeM, setVolumeM] = useState<number>(50)
  const [openFaq, setOpenFaq] = useState<number | null>(0)

  useEffect(() => {
    document.title = t('landing.metaTitle')
    return () => {
      document.title = t('landing.metaTitleDefault')
    }
  }, [t])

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

  const faqs = [
    { q: t('landing.faq.q1'), a: t('landing.faq.a1') },
    { q: t('landing.faq.q2'), a: t('landing.faq.a2') },
    { q: t('landing.faq.q3'), a: t('landing.faq.a3') },
    { q: t('landing.faq.q4'), a: t('landing.faq.a4') },
  ]

  return (
    <div className="flex min-h-screen flex-col bg-background">
      {/* Sticky glass header with interactive menus & conversion CTA */}
      <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur-md">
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
                <DropdownMenuItem onClick={() => document.getElementById('how')?.scrollIntoView({ behavior: 'smooth' })}>
                  <Zap className="size-4 text-muted-foreground" />
                  <div>
                    <p className="text-xs font-medium">{t('landing.nav.howItWorks')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('landing.nav.howItWorksDesc')}</p>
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
                <a
                  href={INTEGRATION_GUIDES_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="block rounded-md px-2 py-1.5 hover:bg-accent"
                >
                  <p className="text-xs font-medium">{t('landing.nav.guides')}</p>
                  <p className="text-[11px] text-muted-foreground">{t('landing.nav.guidesDesc')}</p>
                </a>
                <DropdownMenuSeparator />
                <a
                  href={GITHUB_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center justify-between rounded-md px-2 py-1.5 text-xs font-medium hover:bg-accent"
                >
                  <span>GitHub</span>
                  <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
                </a>
              </DropdownMenuContent>
            </DropdownMenu>

            <a
              href="#pricing"
              className="rounded-lg px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              {t('landing.pricing.kicker')}
            </a>
          </nav>

          <div className="ms-auto flex items-center gap-1.5">
            <a
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground sm:inline-flex"
            >
              GitHub
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>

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
              className={buttonVariants({ size: 'sm', className: 'cta-shimmer hidden sm:inline-flex' })}
            >
              {t('landing.nav.getStarted')}
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 sm:px-6">
        {/* Hero with subtle grid background + Live Routing Simulator */}
        <section
          aria-labelledby="landing-hero-title"
          className="relative -mx-4 overflow-hidden px-4 py-14 sm:-mx-6 sm:px-6 sm:py-20"
        >
          <div
            aria-hidden="true"
            className="bg-grid-pattern pointer-events-none absolute inset-0 -z-10 [mask-image:radial-gradient(ellipse_at_top,black_30%,transparent_75%)] opacity-70"
          />
          <div className="grid items-center gap-10 lg:grid-cols-12 lg:gap-12">
            <div className="animate-fade-up lg:col-span-7">
              <Badge variant="outline" className="mb-5 gap-1.5 rounded-full px-3 py-1 text-xs">
                <Sparkles className="size-3 text-emerald-500" aria-hidden="true" />
                {t('landing.hero.badge')}
              </Badge>

              <h1
                id="landing-hero-title"
                className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl lg:text-[3.25rem] lg:leading-[1.08]"
              >
                {t('landing.hero.title')}
              </h1>

              <p className="mt-5 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
                {t('landing.hero.subtitle')}
              </p>

              <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
                <Link
                  to="/portal/signup"
                  className={buttonVariants({ size: 'lg', className: 'cta-shimmer h-11 px-6 text-base shadow-sm' })}
                >
                  {t('landing.hero.ctaPrimary')}
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
                <a
                  href={API_DOCS_URL}
                  className={buttonVariants({ variant: 'outline', size: 'lg', className: 'h-11 px-5 text-base' })}
                >
                  {t('landing.hero.ctaSecondary')}
                  <ArrowUpRight className="size-4" aria-hidden="true" />
                </a>
              </div>

              <p className="mt-4 text-xs text-muted-foreground">
                {t('landing.hero.trustLine')}
              </p>

              <ul className="mt-8 flex flex-wrap gap-2" aria-label={t('landing.formats.label')}>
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
                  href={INTEGRATION_GUIDES_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-foreground underline decoration-muted-foreground/40 underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  {t('landing.formats.guides')}
                  <ArrowUpRight className="ms-1 inline size-3.5 align-[-2px]" aria-hidden="true" />
                </a>
              </p>
            </div>

            <div className="animate-fade-up lg:col-span-5">
              <RoutingSimulator />
            </div>
          </div>

          {/* Quantified Proof Metrics Strip */}
          <div className="mt-14 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { val: t('landing.metrics.providersVal'), label: t('landing.metrics.providersLabel'), icon: Server },
              { val: t('landing.metrics.formatsVal'), label: t('landing.metrics.formatsLabel'), icon: Braces },
              { val: t('landing.metrics.savingsVal'), label: t('landing.metrics.savingsLabel'), icon: Cpu },
              { val: t('landing.metrics.overheadVal'), label: t('landing.metrics.overheadLabel'), icon: Activity },
            ].map((item) => (
              <div key={item.label} className="spotlight-card rounded-2xl border bg-card/80 p-4 sm:p-5">
                <div className="flex items-center justify-between">
                  <span className="text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl">{item.val}</span>
                  <item.icon className="size-4 text-muted-foreground" aria-hidden="true" />
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">{item.label}</p>
              </div>
            ))}
          </div>
        </section>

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
                    <feature.icon className="size-4 text-foreground" aria-hidden="true" />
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

        {/* Interactive Onboarding Ladder: Hosted Cloud vs Self-Hosted Docker/Node */}
        <Section id="how" kicker={t('landing.how.kicker')} title={t('landing.how.title')}>
          <div className="mb-6">
            <SegmentedControl
              value={deployMode}
              onValueChange={setDeployMode}
              ariaLabel={t('landing.how.title')}
              options={[
                { value: 'hosted', label: t('landing.how.tabHosted') },
                { value: 'selfhost', label: t('landing.how.tabSelfHost') },
              ]}
            />
          </div>

          {deployMode === 'hosted' ? (
            <div className="grid gap-6 lg:grid-cols-12">
              <ol className="space-y-4 lg:col-span-7">
                <Step n={1} title={t('landing.how.hostedStep1Title')}>
                  <p>{t('landing.how.hostedStep1Desc')}</p>
                </Step>
                <Step n={2} title={t('landing.how.hostedStep2Title')}>
                  <p>{t('landing.how.hostedStep2Desc')}</p>
                  <CodeChip>NOWPayments · 300+ Coins · Sandbox Test Mode</CodeChip>
                </Step>
                <Step n={3} title={t('landing.how.hostedStep3Title')}>
                  <p>{t('landing.how.hostedStep3Desc')}</p>
                  <CodeChip>POST /v1/chat/completions — Bearer xlaunch-your-unified-key</CodeChip>
                </Step>
              </ol>

              <div className="spotlight-card flex flex-col justify-between rounded-3xl border bg-card p-6 lg:col-span-5">
                <div className="space-y-3">
                  <Badge variant="secondary" className="gap-1.5">
                    <Server className="size-3" aria-hidden="true" />
                    {t('landing.how.tabSelfHost')}
                  </Badge>
                  <h3 className="text-base font-semibold">{t('landing.how.step1.title')}</h3>
                  <p className="text-sm text-muted-foreground">{t('landing.how.step1.desc')}</p>
                  <CodeChip>docker compose up -d --build</CodeChip>
                  <p className="text-xs text-muted-foreground">{t('landing.how.step1.alt')}</p>
                  <CodeChip>npm install && npm run build && npm start --workspace server</CodeChip>
                  <h4 className="pt-2 text-xs font-semibold">{t('landing.how.step2.title')}</h4>
                  <p className="text-xs text-muted-foreground">{t('landing.how.step2.desc')}</p>
                  <h4 className="pt-1 text-xs font-semibold">{t('landing.how.step3.title')}</h4>
                  <p className="text-xs text-muted-foreground">{t('landing.how.step3.desc')}</p>
                </div>
                <Link
                  to="/portal/signup"
                  className={buttonVariants({ size: 'lg', className: 'cta-shimmer mt-6 w-full' })}
                >
                  {t('landing.hero.ctaPrimary')}
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              </div>
            </div>
          ) : (
            <ol className="max-w-3xl space-y-4">
              <Step n={1} title={t('landing.how.step1.title')}>
                <p>{t('landing.how.step1.desc')}</p>
                <CodeChip>docker compose up -d --build</CodeChip>
                <p className="text-xs">{t('landing.how.step1.alt')}</p>
                <CodeChip>npm install && npm run build && npm start --workspace server</CodeChip>
              </Step>
              <Step n={2} title={t('landing.how.step2.title')}>
                <p>{t('landing.how.step2.desc')}</p>
                <CodeChip>xlaunch-your-unified-key</CodeChip>
              </Step>
              <Step n={3} title={t('landing.how.step3.title')}>
                <p>{t('landing.how.step3.desc')}</p>
                <CodeChip>POST /v1/chat/completions — Bearer xlaunch-your-unified-key</CodeChip>
                <p className="text-xs">{t('landing.how.step3.alt')}</p>
              </Step>
            </ol>
          )}
        </Section>

        {/* Dual Conversion Pricing + Interactive Spend Estimator */}
        <Section id="pricing" kicker={t('landing.pricing.kicker')} title={t('landing.pricing.title')}>
          <div className="grid gap-6 lg:grid-cols-12">
            {/* Featured Pay-As-You-Go NOWPayments Card */}
            <div className="spotlight-card relative flex flex-col rounded-3xl border-2 border-foreground/80 bg-card p-6 shadow-md sm:p-8 lg:col-span-6">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold">{t('landing.pricing.paygTitle')}</p>
                <Badge className="gap-1">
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
                className={buttonVariants({ size: 'lg', className: 'cta-shimmer mt-8 h-11 w-full text-base' })}
              >
                {t('landing.pricing.paygCta')}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </div>

            {/* Self-Hosted Commercial License Card */}
            <div className="spotlight-card flex flex-col rounded-3xl border bg-card p-6 sm:p-8 lg:col-span-6">
              <p className="text-sm font-semibold text-muted-foreground">{t('landing.pricing.software')}</p>
              <p className="mt-4 text-4xl font-semibold tracking-tight">
                {t('landing.pricing.price')}
                <span className="ms-2 text-base font-normal text-muted-foreground">
                  {t('landing.pricing.priceNote')}
                </span>
              </p>
              <ul className="mt-6 flex-1 space-y-3 text-sm text-muted-foreground">
                <li className="flex gap-2.5">
                  <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.bulletSoftware')}
                </li>
                <li className="flex gap-2.5">
                  <KeyRound className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.bulletInference')}
                </li>
                <li className="flex gap-2.5">
                  <Server className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {t('landing.pricing.bulletHosted')}
                </li>
              </ul>
              <Link
                to="/portal/signup"
                className={buttonVariants({ variant: 'outline', size: 'lg', className: 'mt-8 h-11 w-full text-base' })}
              >
                {t('landing.pricing.cta')}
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

        {/* High-Contrast Closing Conversion Banner */}
        <section className="mb-16 rounded-3xl border bg-primary px-6 py-12 text-primary-foreground sm:px-10 sm:py-14">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
            <div className="max-w-2xl">
              <h2 className="text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
                {t('landing.bottomCta.title')}
              </h2>
              <p className="mt-2.5 text-sm text-primary-foreground/80 sm:text-base">
                {t('landing.bottomCta.subtitle')}
              </p>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <Link
                to="/portal/signup"
                className={buttonVariants({
                  variant: 'secondary',
                  size: 'lg',
                  className: 'h-11 px-6 text-base font-medium',
                })}
              >
                {t('landing.bottomCta.primary')}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
              <Link
                to="/portal"
                className="inline-flex h-11 items-center justify-center rounded-lg border border-primary-foreground/25 px-5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary-foreground/10"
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
            © 2026 Northlatch Labs LLC · {t('landing.footer.license')}
          </p>
          <nav aria-label={t('landing.footer.navLabel')} className="flex flex-wrap items-center gap-5 sm:ms-auto">
            <a
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              GitHub
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
            <a
              href={API_DOCS_URL}
              className="transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t('landing.footer.apiDocs')}
            </a>
            <a
              href={INTEGRATION_GUIDES_URL}
              target="_blank"
              rel="noreferrer"
              className="transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t('landing.footer.integrationGuides')}
            </a>
            <Link
              to="/portal"
              className="transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t('landing.nav.signIn')}
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  )
}
