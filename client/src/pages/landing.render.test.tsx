// @vitest-environment jsdom
//
// Mounts the redesigned Controlled-Velocity LandingPage with real i18n
// dictionaries and verifies every conversion section: hero + routing simulator,
// live model catalog explorer, SDK switcher, 8-card feature bento, quickstart,
// pure usage-metered pricing + estimator, FAQ, closing CTA, and zero private
// GitHub or license-sales regressions.
import { beforeAll, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from '@/i18n/I18nProvider'
import LandingPage from '@/pages/LandingPage'

const PRIVATE_GITHUB_URL = 'https://github.com/Northlatch-Labs-LLC/xlaunch-gateway'

let root: Root | null = null

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  document.body.innerHTML = ''
  root = createRoot(document.body)
})

async function renderLanding(): Promise<void> {
  await act(async () => {
    root!.render(
      <MemoryRouter>
        <I18nProvider initialLocale="en">
          <LandingPage />
        </I18nProvider>
      </MemoryRouter>,
    )
  })
}

describe('landing page at /', () => {
  it('renders every commercial acquisition section without license or private-repo links', async () => {
    await renderLanding()
    const text = document.body.textContent ?? ''

    // Landmarks: banner, main, footer, and exactly one h1.
    expect(document.querySelectorAll('header')).toHaveLength(1)
    expect(document.querySelectorAll('main')).toHaveLength(1)
    expect(document.querySelectorAll('footer')).toHaveLength(1)
    expect(document.querySelectorAll('h1')).toHaveLength(1)

    // Hero & routing simulator.
    expect(document.querySelector('h1')?.textContent).toBe(
      'One AI API endpoint. Every top model. Pay only for tokens routed.',
    )
    expect(text).toContain('Claim $5 Free Credit')
    expect(text).toContain('Live Routing Simulator')
    expect(text).toContain('Trigger 429 Spike')

    // Wire-format chips.
    for (const chip of ['OpenAI', 'Anthropic Messages', 'OpenAI Responses', 'Google Gemini', 'Ollama', 'MCP']) {
      expect(text).toContain(chip)
    }

    // Live Model Catalog section (#models).
    expect(text).toContain('99+ models. One unified balance.')
    expect(text).toContain('Qwen3 Coder')
    expect(text).toContain('Gemini 3.5 Flash')

    // SDK switcher.
    expect(text).toContain('Claude Code')
    expect(text).toContain('ANTHROPIC_BASE_URL')

    // Hosted feature grid (eight cards, zero self-host/license cards).
    const featureTitles = [
      'Six wire formats, one key',
      'Sub-second failover & cooldowns',
      'Scoped keys & per-key budgets',
      'Zero-latency response cache',
      'Lossless prompt compression',
      'Micro-dollar ledger telemetry',
      '$5 starter credit on verify',
      'NOWPayments + direct USDC & SUI',
    ]
    for (const title of featureTitles) expect(text).toContain(title)

    // Usage-metered pricing + spend estimator.
    expect(text).toContain('Starter Credit')
    expect(text).toContain('Pay-As-You-Go Credits')
    expect(text).toContain('High-Volume & Teams')
    expect(text).toContain('NOWPayments')
    expect(text).toContain('Interactive Monthly Spend Estimator')
    expect(text).toContain('$100/mo')

    // Interactive FAQ.
    expect(text).toContain('How do I claim the $5 free starter credit?')

    // Regression guards: never expose private GitHub 404 or license/reseller messaging.
    expect(text).not.toContain('Licence required')
    expect(text).not.toContain('Self-Hosted Enterprise')
    expect(text).not.toContain('Proprietary — all rights reserved')
    expect(text).not.toContain('0% license fee')
    expect(text).not.toContain('sell API calls to your own customers')
    expect(text).not.toContain('Zero licenses')
    const anchors = Array.from(document.querySelectorAll('a'))
    expect(anchors.some(a => a.href.startsWith(PRIVATE_GITHUB_URL))).toBe(false)

    // Footer: brand, API docs, Harness link.
    expect(text).toContain('© 2026 Northlatch Labs LLC')
    expect(text).toContain('Usage-metered multi-model AI gateway')
    expect(text).toContain('API Reference')
  })

  it('toggles interactive routing simulator, SDK tabs, model filters, and spend estimator', async () => {
    await renderLanding()

    const simBtn = Array.from(document.querySelectorAll('button')).find(
      b => b.textContent?.includes('Trigger 429 Spike'),
    )
    expect(simBtn).toBeDefined()
    await act(async () => {
      simBtn!.click()
    })
    expect(document.body.textContent).toContain('429 intercepted on primary')

    const cursorTab = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
      b => b.textContent === 'Cursor',
    )
    expect(cursorTab).toBeDefined()
    await act(async () => {
      cursorTab!.click()
    })
    expect(document.body.textContent).toContain('Override OpenAI Base URL')

    const vol250 = Array.from(document.querySelectorAll('button')).find(
      b => b.textContent === '250M',
    )
    expect(vol250).toBeDefined()
    await act(async () => {
      vol250!.click()
    })
    expect(document.body.textContent).toContain('$500/mo')
  })

  it('links out to API docs, Xlaunch Harness, and portal signup/signin', async () => {
    await renderLanding()
    const harnessLink = Array.from(document.querySelectorAll('a')).find(
      a => a.href === 'https://xlaunch.work/' || a.href === 'https://xlaunch.work',
    )
    expect(harnessLink).toBeDefined()
    const portalLinks = Array.from(document.querySelectorAll('a[href="/portal"]'))
    expect(portalLinks.length).toBeGreaterThanOrEqual(2)
    const signupLinks = Array.from(document.querySelectorAll('a[href="/portal/signup"]'))
    expect(signupLinks.length).toBeGreaterThanOrEqual(4)
    const apiDocs = Array.from(document.querySelectorAll('a')).find(a => a.getAttribute('href') === '/v1/docs')
    expect(apiDocs).toBeDefined()
  })

  it('claims the marketing document title', async () => {
    await renderLanding()
    expect(document.title).toBe('Xlaunch Gateway · Unified Multi-Model AI API · $5 Free Starter Credit')
  })
})
