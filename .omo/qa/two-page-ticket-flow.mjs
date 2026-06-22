#!/usr/bin/env node
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { TicketStore } from '../../src/ticketStore.js'
import { createTicketServer } from '../../src/ticketServer.js'

const validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='
const validPngBuffer = Buffer.from(validPngBase64, 'base64')

function parseArgs(argv) {
  const out = {
    role: 'user',
    basePath: '/tickets',
    screenshot: '',
    mobile: false,
    injectRechargeEvent: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const current = argv[i]
    if (current === '--role') out.role = argv[++i] || out.role
    else if (current === '--base-path') out.basePath = argv[++i] || out.basePath
    else if (current === '--screenshot') out.screenshot = argv[++i] || ''
    else if (current === '--mobile') out.mobile = true
    else if (current === '--inject-recharge-event') out.injectRechargeEvent = true
  }
  return out
}

function publicBasePathFor(path) {
  return path === '/ticket-system' || path.startsWith('/ticket-system/') ? '/ticket-system' : ''
}

function assertNoRootEscapes(args, requests) {
  const publicBasePath = publicBasePathFor(args.basePath)
  if (!publicBasePath) return
  const bareRootPattern = /^\/(?:styles\.css|shared\.js|tickets\.js|payments\.js|revenue\.js|app\.js|api(?:\/|$))/
  const escaped = requests.find((path) => bareRootPattern.test(path))
  if (escaped) throw new Error(`Browser request escaped ${publicBasePath} prefix: ${escaped}`)
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'sub2api-ticket-page-qa-'))
}

function parseJson(text, fallback = {}) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function buildFetch() {
  const users = {
    'user-token': { id: 101, username: 'user-token', email: 'user@example.com', role: 'user', status: 'active' },
    'admin-token': { id: 900, username: 'admin-token', email: 'admin@example.com', role: 'admin', status: 'active' },
    'other-token': { id: 102, username: 'other-token', email: 'other@example.com', role: 'user', status: 'active' },
  }
  return async (_url, options = {}) => {
    const token = String(options.headers?.Authorization || '').replace(/^Bearer\s+/i, '')
    const user = users[token]
    if (!user) return new Response(JSON.stringify({ code: 401, message: 'invalid token' }), { status: 401 })
    return new Response(JSON.stringify({ code: 0, data: user }), { status: 200 })
  }
}

function actor(role) {
  return role === 'admin'
    ? { id: '900', name: 'admin-token', email: 'admin@example.com', role: 'admin' }
    : { id: '101', name: 'user-token', email: 'user@example.com', role: 'user' }
}

async function startServer(args) {
  const root = tempDir()
  const dbFile = join(root, 'tickets.sqlite')
  const store = new TicketStore(dbFile)
  const user = actor('user')
  const admin = actor('admin')

  const open = store.createTicket(user, {
    title: 'QA 初始 API 故障',
    category: 'api',
    priority: 'high',
    content: '<script>window.__qaInjected = true</script> 初始内容',
  })
  if (open.error) throw new Error(open.error)
  const billing = store.createTicket(user, {
    title: 'QA 账单筛选样本',
    category: 'billing',
    priority: 'normal',
    content: '用于管理员筛选。',
  })
  if (billing.error) throw new Error(billing.error)
  const closed = store.createTicket(user, {
    title: 'QA 已关闭样本',
    category: 'general',
    priority: 'low',
    content: '用于状态筛选。',
  })
  if (closed.error) throw new Error(closed.error)
  const closedStatus = store.updateStatus(closed.ticket.id, admin, 'closed')
  if (closedStatus.error) throw new Error(closedStatus.error)
  const rechargePlan = store.createRechargePlan(admin, {
    title: 'QA 反向 SSE 充值方案',
    amount: 50,
    currency: 'CNY',
    instructions: '用于验证工单页忽略充值事件。',
    enabled: true,
    sort_order: 1,
    qr_image: { name: 'qa-recharge-qr.png', type: 'image/png', content: validPngBuffer },
  })
  if (rechargePlan.error) throw new Error(rechargePlan.error)
  for (let index = 1; index <= 22; index += 1) {
    const paged = store.createTicket(user, {
      title: `QA 分页样本 ${String(index).padStart(2, '0')}`,
      category: index % 2 === 0 ? 'api' : 'general',
      priority: index % 3 === 0 ? 'high' : 'normal',
      content: '用于管理员分页验证。',
    })
    if (paged.error) throw new Error(paged.error)
  }

  const server = createTicketServer({
    store,
    publicDir: join(process.cwd(), 'public'),
    sub2apiBaseUrl: 'http://sub2api.local',
    fetchImpl: buildFetch(),
    rechargeConfig: { enabled: false },
    sub2apiAdminClient: null,
    publicBasePath: publicBasePathFor(args.basePath),
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { root, dbFile, server, port: server.address().port, store, seeded: { open: open.ticket, billing: billing.ticket, rechargePlan: rechargePlan.plan } }
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  })
  const text = await res.text()
  const data = parseJson(text, { text })
  if (!res.ok) throw new Error(`请求失败 ${res.status}: ${url}: ${text}`)
  return data
}

async function openFirefoxWebDriver() {
  const geckodriver = process.env.GECKODRIVER_BIN || '/snap/bin/geckodriver'
  if (!existsSync(geckodriver)) throw new Error(`geckodriver not found at ${geckodriver}`)
  const child = spawn(geckodriver, ['--host', '127.0.0.1', '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  let driverPort = 0
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const match = `${stdout}\n${stderr}`.match(/127\.0\.0\.1:(\d+)/)
    if (match) {
      driverPort = Number(match[1])
      break
    }
    await delay(100)
  }
  if (!driverPort) {
    child.kill('SIGTERM')
    throw new Error(`无法启动 geckodriver：${stdout}${stderr}`.trim())
  }

  let sessionId = ''
  try {
    const session = await requestJson(`http://127.0.0.1:${driverPort}/session`, {
      method: 'POST',
      body: JSON.stringify({
        capabilities: {
          alwaysMatch: {
            browserName: 'firefox',
            'moz:firefoxOptions': { args: ['-headless'] },
          },
        },
      }),
    })
    sessionId = session.value?.sessionId || session.sessionId
    if (!sessionId) throw new Error('Firefox WebDriver session id unavailable')
  } catch (error) {
    child.kill('SIGTERM')
    throw error
  }

  return {
    child,
    driverPort,
    sessionId,
    async command(path, options = {}) {
      return requestJson(`http://127.0.0.1:${driverPort}/session/${sessionId}${path}`, options)
    },
    async close() {
      await fetch(`http://127.0.0.1:${driverPort}/session/${sessionId}`, { method: 'DELETE' }).catch(() => {})
      child.kill('SIGTERM')
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(1500)])
    },
  }
}

function createFirefoxPage(driver) {
  return {
    driver,
    async send(method, params = {}) {
      if (method === 'Page.enable' || method === 'Runtime.enable' || method === 'DOM.enable') return {}
      if (method === 'Emulation.setDeviceMetricsOverride') {
        await driver.command('/window/rect', {
          method: 'POST',
          body: JSON.stringify({ width: params.width, height: params.height, x: 0, y: 0 }),
        })
        return {}
      }
      if (method === 'Page.navigate') {
        await driver.command('/url', { method: 'POST', body: JSON.stringify({ url: params.url }) })
        return {}
      }
      if (method === 'Runtime.evaluate') {
        const result = await driver.command('/execute/sync', {
          method: 'POST',
          body: JSON.stringify({ script: `return (${params.expression})`, args: [] }),
        })
        return { result: { value: result.value } }
      }
      if (method === 'Page.captureScreenshot') {
        const result = await driver.command('/screenshot')
        return { data: result.value }
      }
      throw new Error(`Unsupported WebDriver bridge method: ${method}`)
    },
    close() {
      return driver.close()
    },
  }
}

async function evaluate(page, expression) {
  const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  return result.result?.value
}

async function waitFor(page, expression, timeoutMs = 10000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const result = await evaluate(page, expression).catch(() => false)
    if (result) return result
    await delay(100)
  }
  throw new Error(`Timeout waiting for: ${expression}`)
}

async function click(page, selector) {
  await waitFor(page, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el && !el.disabled) })()`)
  await evaluate(page, `(() => {
    document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', inline: 'center' })
    return true
  })()`)
  const element = await page.driver.command('/element', {
    method: 'POST',
    body: JSON.stringify({ using: 'css selector', value: selector }),
  })
  const elementId = element.value?.['element-6066-11e4-a52e-4f735466cecf'] || element.value?.ELEMENT
  if (!elementId) throw new Error(`Element id unavailable for ${selector}`)
  try {
    await page.driver.command(`/element/${elementId}/click`, { method: 'POST', body: '{}' })
  } catch {
    await evaluate(page, `(() => { document.querySelector(${JSON.stringify(selector)}).click(); return true })()`)
  }
}

async function typeValue(page, selector, value) {
  await waitFor(page, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
  await evaluate(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    el.value = ${JSON.stringify(value)}
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
}

async function attachSyntheticReplyImage(page, fileName = 'ticket-reply.png') {
  await evaluate(page, `
    (async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(validPngBase64)}), (c) => c.charCodeAt(0))
      const file = new File([bytes], ${JSON.stringify(fileName)}, { type: 'image/png' })
      const input = document.querySelector('#replyImageInput')
      const transfer = new DataTransfer()
      transfer.items.add(file)
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 200))
      return true
    })()
  `)
}

async function attachInvalidReplyImage(page, fileName = 'ticket-reply.txt') {
  await evaluate(page, `
    (async () => {
      const file = new File(['not an image'], ${JSON.stringify(fileName)}, { type: 'text/plain' })
      const input = document.querySelector('#replyImageInput')
      const transfer = new DataTransfer()
      transfer.items.add(file)
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 200))
      return true
    })()
  `)
}

async function createTicketThroughApi(port, token, title) {
  return requestJson(`http://127.0.0.1:${port}/api/tickets?token=${token}`, {
    method: 'POST',
    body: JSON.stringify({
      title,
      category: 'api',
      priority: 'normal',
      content: 'SSE 刷新验证。',
    }),
  })
}

async function createRechargeOrderThroughApi(port, token, planId) {
  return requestJson(`http://127.0.0.1:${port}/api/recharge/orders?token=${token}`, {
    method: 'POST',
    body: JSON.stringify({ plan_id: planId }),
  })
}

async function trackFetches(page, label) {
  await evaluate(page, `(() => {
    const key = ${JSON.stringify(label)}
    window.__qaFetchLog = window.__qaFetchLog || {}
    window.__qaFetchLog[key] = []
    if (!window.__qaOriginalFetch) {
      window.__qaOriginalFetch = window.fetch.bind(window)
      window.fetch = (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || ''
        const activeKey = window.__qaActiveFetchLogKey
        if (activeKey) window.__qaFetchLog[activeKey]?.push(String(url))
        return window.__qaOriginalFetch(...args)
      }
    }
    window.__qaActiveFetchLogKey = key
    return true
  })()`)
}

async function stopFetchTracking(page) {
  return evaluate(page, `(() => {
    const key = window.__qaActiveFetchLogKey
    window.__qaActiveFetchLogKey = ''
    return key ? window.__qaFetchLog?.[key] || [] : []
  })()`)
}

async function injectRechargeEventNoop(page, port, planId) {
  const beforeText = await evaluate(page, 'document.querySelector("#ticketList")?.innerText || ""')
  await trackFetches(page, 'recharge-event-on-ticket-page')
  await createRechargeOrderThroughApi(port, 'user-token', planId)
  await delay(500)
  const fetches = await stopFetchTracking(page)
  const rechargeFetch = fetches.find((url) => /\/api\/(admin\/)?recharge\//.test(url))
  if (rechargeFetch) throw new Error(`Ticket page fetched recharge endpoint after recharge SSE: ${rechargeFetch}`)
  await assertNoPaymentUi(page)
  const ticketStateOk = await evaluate(page, `(() => {
    const listText = document.querySelector('#ticketList')?.innerText || ''
    return document.querySelector('#ticketBoard') && document.querySelector('#ticketList') && listText === ${JSON.stringify(beforeText)}
  })()`)
  if (!ticketStateOk) throw new Error('Ticket page changed visible ticket state after recharge SSE')
}

async function screenshot(page, path) {
  if (!path) return
  const capture = await page.send('Page.captureScreenshot')
  writeFileSync(path, Buffer.from(capture.data, 'base64'))
}

async function navigate(page, url, viewport) {
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await page.send('DOM.enable')
  await page.send('Emulation.setDeviceMetricsOverride', viewport)
  await page.send('Page.navigate', { url })
  await waitFor(page, `location.href.startsWith(${JSON.stringify(url)})`)
  await waitFor(page, 'document.readyState === "complete"')
  await waitFor(page, 'document.body.innerText.includes("工单系统")')
}

async function startRequestTracking(page, label) {
  await evaluate(page, `(() => {
    const key = ${JSON.stringify(label)}
    window.__qaRequestLog = window.__qaRequestLog || {}
    window.__qaRequestLog[key] = []
    const record = (url) => {
      const activeKey = window.__qaActiveRequestLogKey
      if (!activeKey) return
      const parsed = new URL(String(url), window.location.origin)
      window.__qaRequestLog[activeKey]?.push(parsed.pathname + parsed.search)
    }
    if (!window.__qaRequestTrackingInstalled) {
      const originalFetch = window.fetch.bind(window)
      window.fetch = (...args) => {
        record(typeof args[0] === 'string' ? args[0] : args[0]?.url || '')
        return originalFetch(...args)
      }
      const OriginalEventSource = window.EventSource
      window.EventSource = function EventSourceWithQaLog(url, options) {
        record(url)
        return new OriginalEventSource(url, options)
      }
      window.EventSource.prototype = OriginalEventSource.prototype
      window.__qaRequestTrackingInstalled = true
    }
    window.__qaActiveRequestLogKey = key
    for (const resource of performance.getEntriesByType('resource')) record(resource.name)
    return true
  })()`)
}

async function stopRequestTracking(page, args) {
  const requests = await evaluate(page, `(() => {
    for (const resource of performance.getEntriesByType('resource')) {
      const activeKey = window.__qaActiveRequestLogKey
      if (!activeKey) continue
      const parsed = new URL(resource.name, window.location.origin)
      const value = parsed.pathname + parsed.search
      const log = window.__qaRequestLog?.[activeKey]
      if (log && !log.includes(value)) log.push(value)
    }
    const key = window.__qaActiveRequestLogKey
    window.__qaActiveRequestLogKey = ''
    return key ? window.__qaRequestLog?.[key] || [] : []
  })()`)
  assertNoRootEscapes(args, requests)
  return requests
}

async function assertNoPaymentUi(page) {
  const clean = await evaluate(page, `
    !/账户充值|充值历史|二维码方案|充值审核|提交凭证/.test(document.body.innerText) &&
    !document.querySelector('.recharge-panel, .admin-recharge-tools, #rechargePanel')
  `)
  if (!clean) throw new Error('Ticket page rendered payment UI/copy')
}

async function runUserScenario(page, port, args, seeded) {
  const url = `http://127.0.0.1:${port}${args.basePath}?token=user-token&theme=light&lang=zh&ui_mode=embedded`
  await navigate(page, url, args.mobile
    ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }
    : { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  await startRequestTracking(page, 'ticket-user')
  await waitFor(page, 'document.body.innerText.includes("我的工单")')
  await assertNoPaymentUi(page)

  await click(page, '#newTicketToggle')
  await waitFor(page, '!document.querySelector("#composerPanel").classList.contains("hidden")')
  await click(page, '#ticketForm button[type="submit"]')
  await delay(200)
  await typeValue(page, '#titleInput', 'QA 新建工单 <b>安全转义</b>')
  await typeValue(page, '#contentInput', 'QA 创建内容，验证无充值入口。')
  await click(page, '#ticketForm button[type="submit"]')
  await waitFor(page, 'document.body.innerText.includes("QA 新建工单 <b>安全转义</b>")')
  const injected = await evaluate(page, 'Boolean(window.__qaInjected)')
  if (injected) throw new Error('Untrusted ticket content executed script')

  await waitFor(page, 'document.querySelector("#replyInput")')
  await attachInvalidReplyImage(page)
  await waitFor(page, 'document.querySelector("#toast")?.innerText.includes("图片类型不支持")')
  const invalidPreviewCount = await evaluate(page, 'document.querySelectorAll(".reply-image-preview").length')
  if (invalidPreviewCount !== 0) throw new Error('Invalid reply image was accepted')
  await typeValue(page, '#replyInput', '用户补充一张截图')
  await attachSyntheticReplyImage(page)
  await waitFor(page, 'document.querySelector(".reply-image-preview img")')
  await click(page, '#replyForm button[type="submit"]')
  await waitFor(page, 'document.querySelector(".message-image-link img") && document.body.innerText.includes("用户补充一张截图")')
  await assertNoPaymentUi(page)

  await page.send('Page.navigate', { url })
  await waitFor(page, `location.href.startsWith(${JSON.stringify(url)})`)
  await waitFor(page, 'document.readyState === "complete"')
  await waitFor(page, 'document.querySelector(".ticket-item.active") && document.body.innerText.includes("QA 新建工单 <b>安全转义</b>")')
  await assertNoPaymentUi(page)

  await createTicketThroughApi(port, 'user-token', 'QA SSE 用户刷新样本')
  await waitFor(page, 'document.body.innerText.includes("QA SSE 用户刷新样本")')
  if (args.injectRechargeEvent) await injectRechargeEventNoop(page, port, seeded.rechargePlan.id)

  if (args.mobile) {
    await click(page, '#mobileListToggle')
    await click(page, '#mobileToolsToggle')
    await click(page, '#newTicketToggle')
    await waitFor(page, '!document.querySelector("#composerPanel").classList.contains("hidden")')
    const fitsViewport = await evaluate(page, `(() => {
      const width = Math.max(document.documentElement.clientWidth, window.innerWidth || 0)
      const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0)
      return scrollWidth <= width + 1
    })()`)
    if (!fitsViewport) throw new Error('Mobile ticket layout has horizontal overflow')
  }
  if (args.screenshot) await screenshot(page, args.screenshot)
  await stopRequestTracking(page, args)
  return { url }
}

async function runAdminScenario(page, port, args, seeded) {
  const url = `http://127.0.0.1:${port}${args.basePath}?token=admin-token&theme=dark&lang=zh&ui_mode=embedded`
  await navigate(page, url, { width: 1280, height: 920, deviceScaleFactor: 1, mobile: false })
  await startRequestTracking(page, 'ticket-admin')
  await waitFor(page, 'document.body.innerText.includes("工单队列")')
  await assertNoPaymentUi(page)
  await click(page, '#adminToolsToggle')
  await waitFor(page, 'document.body.innerText.includes("待处理") && document.querySelector("#adminFilters")')
  await waitFor(page, '!document.querySelector("#pagination").classList.contains("hidden")')
  await click(page, '#nextPageBtn')
  await waitFor(page, 'document.querySelector("#pageInfo")?.innerText.includes("第 2")')
  await click(page, '#prevPageBtn')
  await waitFor(page, 'document.querySelector("#pageInfo")?.innerText.includes("第 1")')
  await typeValue(page, '#filterSearch', '账单筛选')
  await click(page, '#applyFiltersBtn')
  await waitFor(page, 'document.body.innerText.includes("QA 账单筛选样本")')
  const filteredOut = await evaluate(page, '!document.body.innerText.includes("QA 初始 API 故障")')
  if (!filteredOut) throw new Error('Admin filter did not narrow the ticket queue')
  await click(page, '.ticket-item')
  await waitFor(page, 'document.querySelector("[data-status=answered]")')
  await click(page, '[data-status=answered]')
  await waitFor(page, 'document.body.innerText.includes("已回复")')
  await evaluate(page, '(() => { window.confirm = () => true; return true })()')
  await click(page, '#deleteTicketBtn')
  await waitFor(page, '!document.body.innerText.includes("QA 账单筛选样本")')
  const deletedTicketStillSelected = await evaluate(page, 'window.localStorage.getItem("ticket-page-selected-ticket-id") || ""')
  if (deletedTicketStillSelected) throw new Error('Deleted selected ticket remained persisted')
  await click(page, '#clearFiltersBtn')
  await waitFor(page, 'document.body.innerText.includes("QA 分页样本") && document.querySelector("#pageInfo")?.innerText.includes("第 1")')
  await createTicketThroughApi(port, 'user-token', 'QA SSE 管理员刷新样本')
  await waitFor(page, 'document.body.innerText.includes("QA SSE 管理员刷新样本")')
  if (args.injectRechargeEvent) await injectRechargeEventNoop(page, port, seeded.rechargePlan.id)
  await assertNoPaymentUi(page)
  if (args.screenshot) await screenshot(page, args.screenshot)
  await stopRequestTracking(page, args)
  return { url }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { root, dbFile, server, port, store, seeded } = await startServer(args)
  let browser
  let page
  try {
    browser = await openFirefoxWebDriver()
    page = createFirefoxPage(browser)
    const result = args.role === 'admin'
      ? await runAdminScenario(page, port, args, seeded)
      : await runUserScenario(page, port, args, seeded)
    console.log(JSON.stringify({
      ok: true,
      role: args.role,
      port,
      temp_db: dbFile,
      url: result.url,
      viewport: args.mobile ? '390x844' : args.role === 'admin' ? '1280x920' : '1280x900',
      screenshot: args.screenshot || '',
      injected_recharge_event: args.injectRechargeEvent,
      browser: 'firefox-geckodriver',
      deployment_safety: 'temp sqlite, random port, mock auth, synthetic ticket image',
      cleanup: 'server closed, webdriver closed, temp dir removed in finally',
    }, null, 2))
    console.log(`ARTIFACT: ${join(root, 'tickets.sqlite')}`)
  } catch (error) {
    const location = page ? await evaluate(page, 'location.href').catch(() => '') : ''
    const body = page ? await evaluate(page, 'document.body?.innerText?.slice(0, 1800) || ""').catch(() => '') : ''
    console.error(JSON.stringify({ browser_location: location, browser_body: body }, null, 2))
    throw error
  } finally {
    await page?.close?.()
    await new Promise((resolve) => server.close(resolve))
    store.close()
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch (error) {
      console.error(`cleanup warning: ${error.message}`)
    }
    if (browser?.child && !browser.child.killed) browser.child.kill('SIGTERM')
  }
}

main().catch((error) => {
  console.error(error.stack || error.message)
  process.exit(1)
})
