#!/usr/bin/env node
import { createServer } from 'node:http'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const usage = `Usage: node .omo/qa/revenue-stats-page.mjs [options]

Browser QA scaffold for the revenue statistics page.

Options:
  --role admin|user              Session role to simulate. Default: admin
  --base-path PATH               Revenue page path. Default: /revenue
  --viewport WIDTHxHEIGHT        Browser viewport. Default: 1280x900
  --screenshot PATH              Save a PNG screenshot to PATH
  --check-existing-routes        Also verify /tickets and /payments stay isolated
  --help                         Show this help text
`
const totals = { CNY: '1.00', USD: '19.99' }
const creditedCompatibilityTotals = { CNY: '10.00', USD: '109.99' }
const fixtureStats = {
  range: { from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z', preset: '30d', currency: '' },
  currencies: [
    { currency: 'CNY', payment_amount: totals.CNY, payment_count: 2, average_payment_amount: '150.15', credited_amount: creditedCompatibilityTotals.CNY, credited_count: 9, average_credited_amount: '111.03' },
    { currency: 'USD', payment_amount: totals.USD, payment_count: 1, average_payment_amount: totals.USD, credited_amount: creditedCompatibilityTotals.USD, credited_count: 7, average_credited_amount: creditedCompatibilityTotals.USD },
  ],
  pipeline_snapshot: [
    { status: 'submitted', count: 1, amounts: [{ currency: 'CNY', payment_amount: '88.88', amount: '188.88' }] },
    { status: 'rejected', count: 1, amounts: [{ currency: 'USD', payment_amount: '9.99', amount: '109.99' }] },
    { status: 'credit_failed', count: 1, amounts: [{ currency: 'CNY', payment_amount: '66.66', amount: '166.66' }] },
  ],
  daily_series: [
    { date: '2026-06-15', currency: 'CNY', payment_amount: '100.10', payment_count: 1, credited_amount: '900.10', credited_count: 9 },
    { date: '2026-06-18', currency: 'CNY', payment_amount: '200.20', payment_count: 1, credited_amount: '800.20', credited_count: 8 },
    { date: '2026-06-20', currency: 'USD', payment_amount: totals.USD, payment_count: 1, credited_amount: creditedCompatibilityTotals.USD, credited_count: 7 },
  ],
  top_plans: [
    { plan_id: 'plan-cny-pro', plan_title: '支付 1 CNY 到账 10 USD', currency: 'CNY', payment_amount: totals.CNY, payment_count: 2, credited_amount: creditedCompatibilityTotals.CNY, credited_count: 9 },
    { plan_id: 'plan-usd-basic', plan_title: 'USD Basic', currency: 'USD', payment_amount: totals.USD, payment_count: 1, credited_amount: creditedCompatibilityTotals.USD, credited_count: 7 },
  ],
  top_users: [{ masked_user_id: 'user_0101', currency: 'CNY', payment_amount: totals.CNY, payment_count: 2, credited_amount: creditedCompatibilityTotals.CNY, credited_count: 9 }, { masked_user_id: 'user_0202', currency: 'USD', payment_amount: totals.USD, payment_count: 1, credited_amount: creditedCompatibilityTotals.USD, credited_count: 7 }],
  generated_at: '2026-06-20T00:00:00.000Z',
  fixture_notes: { excluded_outside_range: { currency: 'CNY', payment_amount: '999.99', credited_at: '2026-05-01T00:00:00.000Z' }, pipeline_only_statuses: ['submitted', 'rejected', 'credit_failed'] },
}
const fixtureRevenueClient = `
	const apiPath = (path) => (location.pathname === '/ticket-system' || location.pathname.startsWith('/ticket-system/')) ? '/ticket-system' + path : path
	const session = await fetch(apiPath('/api/session')).then((res) => res.json())
	if (session.user?.role !== 'admin') document.querySelector('#revenueAccessDenied')?.classList.remove('hidden')
	else {
	  const stats = await fetch(apiPath('/api/admin/revenue/stats?preset=30d')).then((res) => res.json())
  document.querySelector('#revenueCurrencyTabs').insertAdjacentHTML('beforeend', stats.currencies.map((item) => '<p>' + item.currency + ' ' + item.credited_amount + '</p>').join(''))
  document.querySelector('#revenuePipeline').insertAdjacentHTML('beforeend', stats.pipeline_snapshot.map((item) => '<p>' + item.status + '</p>').join(''))
  document.querySelector('#revenueTrend').insertAdjacentHTML('beforeend', stats.daily_series.map((item) => '<p>' + item.date + ' ' + item.credited_amount + '</p>').join(''))
  document.querySelector('#revenueTopPlans').insertAdjacentHTML('beforeend', stats.top_plans.map((item) => '<p>' + item.plan_title + ' ' + item.credited_amount + '</p>').join(''))
  document.querySelector('#revenueTopUsers').insertAdjacentHTML('beforeend', stats.top_users.map((item) => '<p>' + item.masked_user_id + ' ' + item.credited_amount + '</p>').join(''))
}
`
const staticFiles = new Set(['/styles.css', '/shared.js', '/revenue.js', '/tickets.js', '/payments.js', '/app.js'])

function fail(message) { throw new Error(message) }
function parseGeckodriverPort(output) {
  const match = /Listening on\s+127[.]0[.]0[.]1:(\d{1,5})/.exec(output) || /127[.]0[.]0[.]1:(\d{1,5})/.exec(output)
  const port = Number(match?.[1] || 0)
  return port > 0 && port <= 65535 ? port : 0
}
function parseViewport(value) {
  const match = /^(\d{2,5})x(\d{2,5})$/.exec(value)
  if (!match) fail(`Invalid --viewport ${value}; expected WIDTHxHEIGHT, for example 1280x900`)
  const viewport = { width: Number(match[1]), height: Number(match[2]) }
  if (viewport.width < 320 || viewport.height < 320) fail(`Invalid --viewport ${value}; minimum supported size is 320x320`)
  return viewport
}
function parseArgs(argv) {
  const args = { role: 'admin', basePath: '/revenue', viewport: parseViewport('1280x900'), screenshot: '', checkExistingRoutes: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index]
    if (current === '--help') args.help = true
    else if (current === '--check-existing-routes') args.checkExistingRoutes = true
    else if (current === '--role') args.role = argv[++index] || ''
    else if (current === '--base-path') args.basePath = argv[++index] || args.basePath
    else if (current === '--viewport') args.viewport = parseViewport(argv[++index] || '')
    else if (current === '--screenshot') args.screenshot = argv[++index] || ''
    else fail(`Unknown argument: ${current}`)
  }
  if (!['admin', 'user'].includes(args.role)) fail(`Invalid --role ${args.role}; expected admin or user`)
  if (!args.basePath.startsWith('/')) fail(`Invalid --base-path ${args.basePath}; expected a leading slash`)
  if (args.screenshot && !existsSync(dirname(resolve(args.screenshot)))) fail(`Screenshot directory does not exist: ${dirname(resolve(args.screenshot))}`)
  return args
}

function publicBasePathFor(path) {
  return path === '/ticket-system' || path.startsWith('/ticket-system/') ? '/ticket-system' : ''
}

function stripPublicBasePath(path, publicBasePath) {
  if (!publicBasePath) return path
  if (path === publicBasePath) return '/'
  if (path.startsWith(`${publicBasePath}/`)) return path.slice(publicBasePath.length)
  return path
}

function assertNoRootEscapes(args, seenRequests) {
  const publicBasePath = publicBasePathFor(args.basePath)
  if (!publicBasePath) return
  const bareRootPattern = /^\/(?:styles\.css|shared\.js|tickets\.js|payments\.js|revenue\.js|app\.js|api(?:\/|$))/
  const escaped = seenRequests.find((path) => bareRootPattern.test(path))
  if (escaped) fail(`Browser request escaped ${publicBasePath} prefix: ${escaped}`)
}
function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type })
  res.end(body)
}
function servePublic(res, publicDir, path) {
  const filePath = join(publicDir, path.slice(1))
  if (path === '/revenue.js' && !existsSync(filePath)) return send(res, 200, 'text/javascript; charset=utf-8', fixtureRevenueClient)
  if (!existsSync(filePath)) return send(res, 404, 'application/json', JSON.stringify({ message: `${path} is not implemented yet` }))
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }
  send(res, 200, types[extname(filePath)] || 'application/octet-stream', readFileSync(filePath))
}
async function startFixtureServer(args) {
  const publicDir = join(process.cwd(), 'public')
  const seenRequests = []
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    seenRequests.push(url.pathname + url.search)
    const routePath = stripPublicBasePath(url.pathname, publicBasePathFor(args.basePath))
    if (routePath === '/api/session') send(res, 200, 'application/json', JSON.stringify({ authenticated: true, user: { id: args.role === 'admin' ? 900 : 101, username: `${args.role}-qa`, role: args.role } }))
    else if (routePath === '/api/admin/revenue/stats') send(res, args.role === 'admin' ? 200 : 403, 'application/json', JSON.stringify(args.role === 'admin' ? fixtureStats : { message: '暂无收入权限' }))
    else if (routePath === '/' || routePath === '/revenue' || routePath === '/revenue.html') servePublic(res, publicDir, '/revenue.html')
    else if (routePath === '/tickets' || routePath === '/tickets.html') servePublic(res, publicDir, '/tickets.html')
    else if (routePath === '/payments' || routePath === '/payments.html') servePublic(res, publicDir, '/payments.html')
    else if (staticFiles.has(routePath)) servePublic(res, publicDir, routePath)
    else send(res, 404, 'application/json', JSON.stringify({ message: `No fixture route for ${url.pathname}` }))
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  return { server, port: server.address().port, seenRequests }
}
async function requestJson(url, options = {}) {
  const res = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } })
  const text = await res.text()
  if (!res.ok) fail(`Request failed ${res.status}: ${url}: ${text}`)
  return text ? JSON.parse(text) : {}
}
async function openFirefoxWebDriver() {
  const geckodriver = process.env.GECKODRIVER_BIN || '/snap/bin/geckodriver'
  if (!existsSync(geckodriver)) fail(`geckodriver not found at ${geckodriver}`)
  const child = spawn(geckodriver, ['--host', '127.0.0.1', '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk.toString() })
  child.stderr.on('data', (chunk) => { output += chunk.toString() })
  let driverPort = 0
  for (let attempt = 0; attempt < 80; attempt += 1) {
    driverPort = parseGeckodriverPort(output)
    if (driverPort) break
    await delay(100)
  }
  if (!driverPort) { child.kill('SIGTERM'); fail(`Unable to start geckodriver: ${output}`) }
  try {
    const session = await requestJson(`http://127.0.0.1:${driverPort}/session`, { method: 'POST', body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': { args: ['-headless'] } } } }) })
    const sessionId = session.value?.sessionId || session.sessionId
    if (!sessionId) fail('Firefox WebDriver session id unavailable')
    return { child, command: (path, options = {}) => requestJson(`http://127.0.0.1:${driverPort}/session/${sessionId}${path}`, options), close: () => closeDriver(child, driverPort, sessionId) }
  } catch (error) { child.kill('SIGTERM'); throw error }
}
async function closeDriver(child, driverPort, sessionId) {
  await fetch(`http://127.0.0.1:${driverPort}/session/${sessionId}`, { method: 'DELETE' }).catch(() => {})
  child.kill('SIGTERM')
  await Promise.race([new Promise((resolveExit) => child.once('exit', resolveExit)), delay(1500)])
}
function createFirefoxPage(driver) {
  return { driver, send: (method, params = {}) => sendBrowserCommand(driver, method, params), close: () => driver.close() }
}
async function sendBrowserCommand(driver, method, params) {
  if (['Page.enable', 'Runtime.enable', 'DOM.enable'].includes(method)) return {}
  if (method === 'Emulation.setDeviceMetricsOverride') return driver.command('/window/rect', { method: 'POST', body: JSON.stringify({ width: params.width, height: params.height, x: 0, y: 0 }) }).then(() => ({}))
  if (method === 'Page.navigate') return driver.command('/url', { method: 'POST', body: JSON.stringify({ url: params.url }) }).then(() => ({}))
  if (method === 'Runtime.evaluate') return driver.command('/execute/sync', { method: 'POST', body: JSON.stringify({ script: `return (${params.expression})`, args: [] }) }).then((result) => ({ result: { value: result.value } }))
  if (method === 'Page.captureScreenshot') return driver.command('/screenshot').then((result) => ({ data: result.value }))
  fail(`Unsupported WebDriver bridge method: ${method}`)
}
async function evaluate(page, expression) {
  const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  return result.result?.value
}
async function waitFor(page, expression, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(page, expression).catch(() => false)) return
    await delay(100)
  }
  fail(`Timeout waiting for: ${expression}`)
}
async function assertBrowserState(page, args, seenRequests) {
  await waitFor(page, args.role === 'admin' ? `document.body.innerText.includes('1 CNY') && document.body.innerText.includes('19.99 USD')` : `document.body.innerText.includes('暂无收入权限') || document.body.innerText.includes('没有查看收入统计')`)
  if (args.role === 'user' && seenRequests.some((path) => stripPublicBasePath(path.split('?')[0], publicBasePathFor(args.basePath)) === '/api/admin/revenue/stats')) fail('Non-admin user path fetched /api/admin/revenue/stats')
  const expectedPaymentPath = `${publicBasePathFor(args.basePath)}/payments`
  const checks = await evaluate(page, `(() => { const text = document.body.innerText; const size = { viewport: Math.max(document.documentElement.clientWidth, window.innerWidth || 0), scrollWidth: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0) }; const paymentLink = document.querySelector('#paymentDeskLink')?.href || ''; const paymentUrl = new URL(paymentLink); return { cny: text.includes('1 CNY'), usd: text.includes('19.99 USD'), splitFixture: text.includes('支付 1 CNY 到账 10 USD'), paymentLink: paymentUrl.pathname === ${JSON.stringify(expectedPaymentPath)} && paymentUrl.searchParams.get('token') === 'admin-token' && paymentUrl.searchParams.get('theme') === 'light' && paymentUrl.searchParams.get('lang') === 'zh' && paymentUrl.searchParams.get('ui_mode') === 'embedded', outsideRangeExcluded: !text.includes('999.99'), pipeline: ['submitted', 'rejected', 'credit_failed'].every((status) => text.includes(status)) || ['待审核', '已拒绝', '发放失败'].every((status) => text.includes(status)), maskedUsers: text.includes('user_0101') && text.includes('user_0202'), leak: /admin@example\\.com|user@example\\.com|payment_reference|redeem_code|proof_image|admin_note|reject_reason|sub2api_|idempotency_key|x-api-key|qa-admin-key/.test(text), overflow: size.scrollWidth > size.viewport } })()`)
  const paymentChecks = await evaluate(page, `(() => { const text = document.body.innerText; const paymentSections = [document.querySelector('#revenueCurrencyTabs'), document.querySelector('#revenueTrend'), document.querySelector('#revenueTopPlans'), document.querySelector('#revenueTopUsers')].map((el) => el?.innerText || '').join(' '); const pipelineText = document.querySelector('#revenuePipeline')?.innerText || ''; return { copy: text.includes('付款收入') && text.includes('用户付款收入') && text.includes('笔用户付款'), values: paymentSections.includes('1 CNY') && paymentSections.includes('19.99 USD') && !paymentSections.includes('109.99 USD') && !text.includes('已到账收入'), pipelineValues: pipelineText.includes('88.88 CNY') && pipelineText.includes('9.99 USD') && pipelineText.includes('66.66 CNY') && !pipelineText.includes('188.88 CNY') && !pipelineText.includes('166.66 CNY') } })()`)
  if (args.role === 'admin') {
    const paymentFailures = ['copy', 'values', 'pipelineValues'].filter((key) => paymentChecks[key] !== true)
    if (paymentFailures.length) fail(`Admin payment-basis assertions failed: ${paymentFailures.join(', ')}`)
    const failures = ['cny', 'usd', 'splitFixture', 'paymentLink', 'outsideRangeExcluded', 'pipeline', 'maskedUsers'].filter((key) => checks[key] !== true)
    if (failures.length) fail(`Admin fixture assertions failed: ${failures.join(', ')}`)
  }
  if (checks.leak) fail('Revenue page exposed raw email or internal fields')
  if (checks.overflow) fail('Horizontal overflow detected: scrollWidth > viewport')
  assertNoRootEscapes(args, seenRequests)
}
async function assertExistingRoutes(port) {
  for (const route of [{ path: '/tickets', required: 'ticketBoard' }, { path: '/payments', required: 'adminRechargeTools' }]) {
    const body = await fetch(`http://127.0.0.1:${port}${route.path}`).then((res) => res.text())
    if (!body.includes(route.required)) fail(`${route.path} did not include ${route.required}`)
    if (body.includes('revenueContent')) fail(`${route.path} unexpectedly included revenueContent`)
  }
}
async function runBrowserScenario(args, port, page, seenRequests) {
  const url = `http://127.0.0.1:${port}${args.basePath}?token=${args.role}-token&theme=light&lang=zh&ui_mode=embedded`
  await page.send('Page.enable'); await page.send('Runtime.enable'); await page.send('DOM.enable')
  await page.send('Emulation.setDeviceMetricsOverride', { ...args.viewport, deviceScaleFactor: 1, mobile: args.viewport.width < 768 })
  await page.send('Page.navigate', { url })
  await waitFor(page, `location.href.startsWith(${JSON.stringify(url)})`)
  await waitFor(page, 'document.readyState === "complete" && document.querySelector("#revenueContent")')
  await assertBrowserState(page, args, seenRequests)
  if (args.screenshot) writeFileSync(args.screenshot, Buffer.from((await page.send('Page.captureScreenshot')).data, 'base64'))
}
async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) return console.log(usage)
  const fixtureServer = await startFixtureServer(args)
  let browser; let page
  try {
    if (args.checkExistingRoutes) await assertExistingRoutes(fixtureServer.port)
    browser = await openFirefoxWebDriver(); page = createFirefoxPage(browser)
    await runBrowserScenario(args, fixtureServer.port, page, fixtureServer.seenRequests)
    const statsPath = `${publicBasePathFor(args.basePath)}/api/admin/revenue/stats`
    console.log(JSON.stringify({ ok: true, role: args.role, base_path: args.basePath, viewport: `${args.viewport.width}x${args.viewport.height}`, screenshot: args.screenshot, admin_stats_fetches: fixtureServer.seenRequests.filter((path) => path.startsWith(statsPath)).length, fixture_totals: totals, privacy: 'masked users only; no raw email/internal fields', overflow: 'scrollWidth <= viewport', browser: 'firefox-geckodriver' }, null, 2))
  } finally {
    await page?.close?.()
    await new Promise((resolveClose) => fixtureServer.server.close(resolveClose))
    if (browser?.child && !browser.child.killed) browser.child.kill('SIGTERM')
  }
}
main().catch((error) => { console.error(error.stack || error.message); process.exit(1) })
