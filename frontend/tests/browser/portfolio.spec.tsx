import { expect } from '@playwright/test'
import {
  advanceChatFixtureStep,
  completeChatFixture,
  getChatFixtureCounts,
  installChatFixture,
  storageKey,
  test,
} from './fixtures'
import { renderMarkdownFixture } from './render-markdown'

test('streams, announces once on completion, retries, restores history and clears', async ({
  page,
}) => {
  await installChatFixture(page, {
    responses: ['A complete **answer** about engineering.', 'A regenerated answer about projects.'],
    manualFinish: true,
  })
  await page.goto('/')
  const input = page.getByRole('textbox', { name: 'Ask a question' })
  const transcript = page.getByRole('region', { name: 'Conversation' })
  const announcement = page.getByRole('status')
  const sendButton = page.getByRole('button', { name: 'Send', exact: true })
  const stopButton = page.getByRole('button', { name: 'Stop', exact: true })

  await expect(announcement).toBeEmpty()
  await expect(sendButton).toBeDisabled()
  await input.fill('Tell me about your engineering work')
  await input.press('Enter')
  await expect(stopButton).toBeVisible()
  await expect(input).toBeEnabled()
  await expect(transcript).toContainText('A complete')
  await expect(announcement).toBeEmpty()
  await completeChatFixture(page)
  await expect(announcement).toHaveText('A complete **answer** about engineering.')
  await expect(sendButton).toBeVisible()
  await expect(stopButton).toHaveCount(0)
  await expect(transcript.locator('strong')).toHaveText('answer')

  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(stopButton).toBeVisible()
  await expect(announcement).toBeEmpty()
  await expect(transcript).toContainText('A regenerated')
  await completeChatFixture(page)
  await expect(announcement).toHaveText('A regenerated answer about projects.')
  await expect(sendButton).toBeVisible()

  await page.reload()
  await expect(transcript).toContainText('A regenerated answer about projects.')
  await expect(announcement).toBeEmpty()

  await expect(page.getByRole('button', { name: 'New chat', exact: true })).toHaveCount(0)
  await input.fill('/clear')
  await input.press('Enter')
  await expect(transcript.getByTestId('intro-briefing')).toBeVisible()
  await expect(transcript.getByTestId('starter-prompts')).toBeVisible()
  await expect(transcript).not.toContainText('A regenerated answer')
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), storageKey)).toBeNull()
})

test('stops a partial response without reporting a failed completion', async ({ page }) => {
  await installChatFixture(page, {
    responses: ['A response that would finish much later.'],
    manualFinish: true,
  })
  await page.goto('/')
  const input = page.getByRole('textbox', { name: 'Ask a question' })
  const transcript = page.getByRole('region', { name: 'Conversation' })
  await input.fill('Tell me about your projects')
  await input.press('Enter')
  await expect(transcript).toContainText('A response')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  await expect(page.getByRole('status')).toBeEmpty()
  await expect(transcript.getByRole('alert')).toHaveCount(0)
  await expect(page.getByText('Response interrupted', { exact: true })).toHaveCount(0)
})

for (const failure of ['blocked', 'quota'] as const) {
  test(`keeps chat and /clear working after ${failure} storage failure`, async ({ page }) => {
    await installChatFixture(page, { responses: ['An in-memory answer.'] })
    await page.addInitScript(
      ({ failure, storageKey }) => {
        if (failure === 'blocked') {
          Object.defineProperty(window, 'localStorage', {
            get() {
              throw new DOMException('Storage unavailable', 'SecurityError')
            },
          })
        } else {
          const originalSetItem = Storage.prototype.setItem
          Storage.prototype.setItem = function (key, value) {
            if (key === storageKey) {
              throw new DOMException('Storage full', 'QuotaExceededError')
            }
            originalSetItem.call(this, key, value)
          }
        }
      },
      { failure, storageKey },
    )
    await page.goto('/')
    const input = page.getByRole('textbox', { name: 'Ask a question' })
    await input.fill('Tell me about your work')
    await input.press('Enter')
    await expect(page.getByRole('region', { name: 'Conversation' })).toContainText(
      'An in-memory answer.',
    )
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    await expect(page.getByText('Local history unavailable', { exact: true })).toHaveCount(1)
    await page.getByRole('button', { name: 'Dismiss notification' }).click()
    await expect(page.getByText('Local history unavailable', { exact: true })).toHaveCount(0)
    await input.fill('/clear')
    await input.press('Enter')
    await expect(page.getByRole('region', { name: 'Conversation' })).not.toContainText(
      'An in-memory answer.',
    )
    await expect(page.getByText('Local history unavailable', { exact: true })).toHaveCount(0)
  })
}

test('renders SSR intro on / immediately under reduced motion', async ({ page }) => {
  await installChatFixture(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const response = await page.goto('/')
  expect(response?.status()).toBe(200)

  const intro = page.getByTestId('intro-briefing')
  await expect(intro).toHaveAttribute('data-intro-state', 'complete')
  await expect(page.getByTestId('intro-live-layer')).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1, name: 'Jonathan Segovia' })).toBeVisible()
  await expect(intro).toContainText(
    'Run /career to see my career experience, /projects to browse my projects with GitHub links, or ask me anything below.',
  )
  await expect(
    page.locator('[data-testid="starter-prompts"] button[data-starter-command]'),
  ).toHaveCount(2)
  await expect.poll(() => getChatFixtureCounts(page)).toEqual({ chatRequests: 0, wakeRequests: 0 })
})

test('reveals intro in real time and skips immediately on typing or starter click', async ({
  page,
}) => {
  await installChatFixture(page, {
    responses: ['Career summary from starter prompt.'],
  })
  const intro = page.getByTestId('intro-briefing')
  const liveLayer = page.getByTestId('intro-live-layer')
  const input = page.getByRole('textbox', { name: 'Ask a question' })

  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(intro).toHaveAttribute('data-intro-state', 'animating')
  await expect(liveLayer).toBeVisible()
  await expect(intro).toHaveAttribute('data-intro-state', 'complete')
  await expect(liveLayer).toHaveCount(0)

  await page.evaluate(() => sessionStorage.clear())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(intro).toHaveAttribute('data-intro-state', 'animating')
  await input.fill('Quick question')
  await expect(intro).toHaveAttribute('data-intro-state', 'complete')
  await expect(liveLayer).toHaveCount(0)
  await expect(input).toHaveValue('Quick question')

  await page.evaluate(() => sessionStorage.clear())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(intro).toHaveAttribute('data-intro-state', 'animating')
  const firstStarter = page
    .locator('[data-testid="starter-prompts"] button[data-starter-command="/career"]')
    .first()
  const expectedPrompt = (await firstStarter.getAttribute('data-starter-prompt')) ?? ''
  expect(expectedPrompt).not.toBe('')
  await firstStarter.click()
  await expect(intro).toHaveAttribute('data-intro-state', 'complete')
  await expect(liveLayer).toHaveCount(0)

  const transcript = page.getByRole('region', { name: 'Conversation' })
  await expect(transcript).toContainText(expectedPrompt)
  await expect(transcript).toContainText('Career summary from starter prompt.')
})

test('shows cold-start wake and multi-step agent activity phases before clearing on completion', async ({
  page,
}) => {
  await installChatFixture(page, {
    responses: ['Cold-start answer after two context steps.'],
    wakeStatus: 'warming',
    stepCount: 2,
    stepDelayMs: 120,
    manualSteps: true,
    manualFinish: true,
  })
  await page.goto('/')

  const wakeReadiness = page.getByTestId('wake-readiness')
  const activityStrip = page.getByTestId('agent-activity-strip')
  const input = page.getByRole('textbox', { name: 'Ask a question' })
  const transcript = page.getByRole('region', { name: 'Conversation' })

  await expect(wakeReadiness).toHaveAttribute('data-wake-state', 'idle')
  await expect(wakeReadiness).toContainText('standby')
  await expect.poll(() => getChatFixtureCounts(page)).toEqual({ chatRequests: 0, wakeRequests: 0 })

  await input.fill('How did you build segov.dev?')
  await expect(wakeReadiness).toHaveAttribute('data-wake-state', 'warming')
  await expect(wakeReadiness).toContainText('warming…')
  await expect.poll(() => getChatFixtureCounts(page)).toEqual({ chatRequests: 0, wakeRequests: 1 })

  await input.press('Enter')
  await expect(activityStrip).toHaveAttribute('data-activity-phase', 'waking')
  await expect(activityStrip).toContainText('Waking inference server…')

  await advanceChatFixtureStep(page)
  await expect(activityStrip).toHaveAttribute('data-activity-phase', 'step')
  await expect(activityStrip).toContainText('Checking context…')

  await advanceChatFixtureStep(page)
  await expect(activityStrip).toHaveAttribute('data-activity-phase', 'step')
  await expect(activityStrip).toContainText('Gathering additional context…')

  await advanceChatFixtureStep(page)
  await expect(activityStrip).toHaveCount(0)
  await expect(transcript).toContainText('Cold-start')
  await expect(transcript.locator('[data-activity-summary="true"]')).toContainText(
    'Checked context (2 steps)',
  )

  await completeChatFixture(page)
  await expect(transcript).toContainText('Cold-start answer after two context steps.')
  await expect(activityStrip).toHaveCount(0)
  await expect(wakeReadiness).toHaveAttribute('data-wake-state', 'warmed')
  await expect(wakeReadiness).toContainText('ready')
})

test('handles slash commands locally and expands /projects while sending bare words to /api/chat', async ({
  page,
}) => {
  await installChatFixture(page, {
    responses: ['Bare help was answered by the assistant.', 'Here are my projects on GitHub.'],
  })
  await page.goto('/')

  const input = page.getByRole('textbox', { name: 'Ask a question' })
  const transcript = page.getByRole('region', { name: 'Conversation' })
  const palette = page.getByRole('listbox', { name: 'Slash commands' })

  await input.fill('/help')
  await expect(palette).toBeVisible()
  await input.press('Enter')
  await expect(transcript.locator('[data-local-entry="true"]')).toContainText('/career')
  await expect(transcript.locator('[data-local-entry="true"]')).toContainText('/projects')
  await expect(transcript.locator('[data-local-entry="true"]')).toContainText(
    '/help - show this help',
  )
  await expect.poll(() => getChatFixtureCounts(page)).toMatchObject({ chatRequests: 0 })

  await input.fill('help')
  await expect(palette).toHaveCount(0)
  await input.press('Enter')
  await expect(transcript).toContainText('Bare help was answered by the assistant.')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
  await expect.poll(() => getChatFixtureCounts(page)).toMatchObject({ chatRequests: 1 })

  await input.fill('/projects')
  await expect(palette).toBeVisible()
  await input.press('Enter')
  await expect(transcript).toContainText('What projects have you built? Include GitHub links.')
  await expect(transcript).toContainText('Here are my projects on GitHub.')
  await expect.poll(() => getChatFixtureCounts(page)).toMatchObject({ chatRequests: 2 })

  await input.fill('/clear')
  await expect(palette).toBeVisible()
  await input.press('Enter')
  await expect(transcript.locator('[data-local-entry="true"]')).toHaveCount(0)
  await expect(transcript.locator('[data-message-role="user"]')).toHaveCount(0)
  await expect(transcript.locator('[data-message-role="assistant"]')).toHaveCount(0)
  await expect(transcript.getByTestId('starter-prompts')).toBeVisible()
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), storageKey)).toBeNull()
  await expect.poll(() => getChatFixtureCounts(page)).toMatchObject({ chatRequests: 2 })
})

test('renders inline GitHub repo pills for markdown links', async ({ page }) => {
  await installChatFixture(page, {
    responses: ['Explore [segov-dev](https://github.com/jsegov/segov-dev) for the source code.'],
  })
  await page.goto('/')

  const input = page.getByRole('textbox', { name: 'Ask a question' })
  const transcript = page.getByRole('region', { name: 'Conversation' })

  await input.fill('Share your GitHub repos')
  await input.press('Enter')

  const pill = transcript.locator(
    'a[data-github-pill="true"][href="https://github.com/jsegov/segov-dev"][target="_blank"][rel="noopener noreferrer"]',
  )
  await expect(pill).toBeVisible()
  await expect(pill).toHaveText('segov-dev')
})

test('permanently redirects retired routes to / with HTTP 308', async ({ page, request }) => {
  await installChatFixture(page)

  for (const retiredPath of ['/ama', '/career', '/projects']) {
    const response = await request.get(retiredPath, { maxRedirects: 0 })
    expect(response.status(), `${retiredPath} should return 308`).toBe(308)
    const location = response.headers()['location'] ?? ''
    expect(location, `${retiredPath} should include a location header`).not.toBe('')
    expect(new URL(location, response.url()).pathname).toBe('/')
  }

  const navigation = await page.goto('/projects')
  expect(navigation?.status()).toBe(200)
  expect(new URL(page.url()).pathname).toBe('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Jonathan Segovia' })).toBeVisible()
})

test('keeps /blog intact and renders a clean 404 without retired links', async ({ page }) => {
  await installChatFixture(page)

  const blogResponse = await page.goto('/blog')
  expect(blogResponse?.status()).toBe(200)
  const nav = page.getByRole('navigation', { name: 'Main navigation' })
  await expect(nav.getByRole('link', { name: 'Blog', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await expect(nav).toContainText('~/segov/blog:$')
  await expect(page.getByRole('heading', { level: 1, name: 'Blog' })).toBeVisible()

  await expect(nav.getByRole('link', { name: 'Home', exact: true })).toHaveCount(0)
  await nav.getByRole('link', { name: '~/segov/blog:$', exact: true }).click()
  await expect(page).toHaveURL((url) => url.pathname === '/')
  await expect(page.getByRole('heading', { level: 1, name: 'Jonathan Segovia' })).toBeVisible()

  const notFoundResponse = await page.goto('/does-not-exist')
  expect(notFoundResponse?.status()).toBe(404)
  await expect(
    page.getByRole('heading', { level: 1, name: 'Command Not Found (404)' }),
  ).toBeAttached()
  const mainLinks = page.getByRole('main').getByRole('link')
  await expect(mainLinks).toHaveCount(2)
  await expect(mainLinks.nth(0)).toHaveText('Home')
  await expect(mainLinks.nth(0)).toHaveAttribute('href', '/')
  await expect(mainLinks.nth(1)).toHaveText('Blog')
  await expect(mainLinks.nth(1)).toHaveAttribute('href', '/blog')
  await expect(page.locator('a[href="/career"], a[href="/projects"], a[href="/ama"]')).toHaveCount(
    0,
  )
})

test('honors System theme while retaining the initial dark default', async ({ page }) => {
  await installChatFixture(page)
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.getByRole('button', { name: 'Toggle theme' }).click()
  await page.getByRole('menuitem', { name: 'System', exact: true }).click()
  await expect(page.locator('html')).toHaveClass(/light/)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.reload()
  await expect(page.locator('html')).toHaveClass(/dark/)
})

test('mobile navigation supports keyboard opening and Escape focus restoration', async ({
  page,
}) => {
  await installChatFixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const toggle = page.getByRole('button', { name: 'Toggle navigation' })
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const blog = page.getByRole('link', { name: 'Blog', exact: true })
  await blog.focus()
  await page.keyboard.press('Escape')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle).toBeFocused()
  await expect(blog).not.toBeVisible()
})

test('browser preserves the blog renderer structure and fragment navigation', async ({ page }) => {
  const content =
    '## Example\n\n```ts\nconst typed = true\n```\n\n```\nplain block\n```\n\n![Example](/placeholder.svg "Caption")\n\n[Jump](#target)'
  const markup = renderMarkdownFixture(content)
  await page.route('**/__fixtures/markdown', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="en"><body>${markup}<p id="target">Target</p></body></html>`,
    }),
  )
  await page.goto('/__fixtures/markdown')
  await expect(page.locator('pre')).toHaveCount(2)
  await expect(page.locator('pre > code')).toHaveCount(2)
  await expect(page.locator('pre pre, p div, [node]')).toHaveCount(0)
  await expect(page.getByRole('img', { name: 'Example' })).toBeVisible()
  await page.getByRole('link', { name: 'Jump' }).click()
  await expect(page).toHaveURL(/#target$/)
})
