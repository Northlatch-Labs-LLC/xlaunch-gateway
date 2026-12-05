// @vitest-environment jsdom
//
// Mounts the redesigned LandingPage with real i18n dictionaries and verifies
// every conversion section, interactive simulator, SDK switcher, feature grid,
// onboarding steps, dual pricing + estimator, FAQ accordion, CTAs, and footer.
import { beforeAll, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from '@/i18n/I18nProvider'
import LandingPage from '@/pages/LandingPage'

const GITHUB_URL = 'https://github.com/Northlatch-Labs-LLC/xlaunch-gateway'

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
  it('renders every marketing section, simulator, SDK switcher, pricing, and FAQ in the DOM', async () => {
    await renderLanding()
    const text = document.body.textContent ?? ''

    // Landmarks: banner, main, footer, and exactly one h1.
    expect(document.querySelectorAll('header')).toHaveLength(1)
    expect(document.querySelectorAll('main')).toHaveLength(1)
    expect(document.querySelectorAll('footer')).toHaveLength(1)
    expect(document.querySelectorAll('h1')).toHaveLength(1)

    // Hero & routing simulator.
    expect(document.querySelector('h1')?.textContent).toBe(
      'One endpoint for 44+ AI providers. Your keys, your rules.',
    )
    expect(text).toContain('Live Routing Simulator')
    expect(text).toContain('Trigger 429 Spike')

    // Wire-format chips.
    for (const chip of ['OpenAI', 'Anthropic Messages', 'OpenAI Responses', 'Google Gemini', 'Ollama', 'MCP']) {
      expect(text).toContain(chip)
    }

    // SDK switcher.
    expect(text).toContain('Claude Code')
    expect(text).toContain('ANTHROPIC_BASE_URL')

    // Feature grid: eight cards, headings from the i18n files.
    const featureTitles = [
      'Five formats, one endpoint',
      'Automatic failover and cooldowns',
      'Per-key quota & spend caps',
      'Zero-latency response cache',
      'Lossless prompt compression',
      'Real-time cost & latency telemetry',
      'Self-hosted: SQLite, one process',
      'Commercially licensed & sovereign',
    ]
    for (const title of featureTitles) expect(text).toContain(title)

    // How it works: real deployment commands remain visible.
    expect(text).toContain('Deploy the gateway')
    expect(text).toContain('docker compose up -d --build')
    expect(text).toContain('npm start --workspace server')
    expect(text).toContain('POST /v1/chat/completions')

    // Pricing: NOWPayments pay-as-you-go + commercial licence + spend estimator.
    expect(text).toContain('Pay-As-You-Go Gateway Credits')
    expect(text).toContain('NOWPayments.io')
    expect(text).toContain('Licence required')
    expect(text).toContain('Interactive Monthly Spend Estimator')
    expect(text).toContain('$100/mo')

    // Interactive FAQ.
    expect(text).toContain('How do NOWPayments crypto top-ups and Sandbox tests work?')

    // Footer: repo, license, API docs.
    expect(text).toContain('© 2026 Northlatch Labs LLC')
    expect(text).toContain('Proprietary — all rights reserved')
    expect(text).toContain('API reference')
  })

  it('toggles interactive routing simulator, SDK tabs, and spend estimator', async () => {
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

  it('links out to GitHub, API docs, and portal signup/signin', async () => {
    await renderLanding()
    const github = Array.from(document.querySelectorAll('a')).find(
      a => a.href === GITHUB_URL,
    )
    expect(github).toBeDefined()
    const portalLinks = Array.from(document.querySelectorAll('a[href="/portal"]'))
    expect(portalLinks.length).toBeGreaterThanOrEqual(2)
    const signupLinks = Array.from(document.querySelectorAll('a[href="/portal/signup"]'))
    expect(signupLinks.length).toBeGreaterThanOrEqual(3)
    const apiDocs = Array.from(document.querySelectorAll('a')).find(a => a.getAttribute('href') === '/v1/docs')
    expect(apiDocs).toBeDefined()
  })

  it('claims the marketing document title', async () => {
    await renderLanding()
    expect(document.title).toBe('Xlaunch Gateway · One API Key for 44+ AI Providers & Zero Downtime')
  })
})
