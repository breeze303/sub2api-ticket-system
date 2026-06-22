#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { deflateSync } from 'node:zlib'
import { TicketStore } from '../../src/ticketStore.js'
import { createTicketServer } from '../../src/ticketServer.js'

const evidenceDir = resolve(process.cwd(), '../.omo/evidence')
const paymentWords = '/api/tickets|ticketBoard|ticketList|newTicketToggle|工单队列|新建工单|问题描述|优先级'

const pngCrcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = pngCrcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const lengthBuffer = Buffer.alloc(4)
  const crcBuffer = Buffer.alloc(4)
  lengthBuffer.writeUInt32BE(data.length, 0)
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([lengthBuffer, typeBuffer, data, crcBuffer])
}

function buildPngBuffer(width = 180, height = 180, accent = [37, 99, 235]) {
  const rows = []
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4)
    for (let x = 0; x < width; x += 1) {
      const offset = 1 + x * 4
      const marker = ((x >> 4) + (y >> 4)) % 3 === 0
      const color = marker ? accent : [248, 250, 252]
      row[offset] = color[0]
      row[offset + 1] = color[1]
      row[offset + 2] = color[2]
      row[offset + 3] = 255
    }
    rows.push(row)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'binary'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const qrBuffer = buildPngBuffer(220, 220, [15, 118, 110])
const proofBuffer = buildPngBuffer(320, 180, [180, 83, 9])

function parseArgs(argv) {
  const out = {
    role: '',
    basePath: '/payments',
    action: 'full',
    screenshot: '',
    injectTicketEvent: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index]
    if (current === '--role') out.role = argv[++index] || out.role
    else if (current === '--base-path') out.basePath = argv[++index] || out.basePath
    else if (current === '--action') out.action = argv[++index] || out.action
    else if (current === '--screenshot') out.screenshot = argv[++index] || ''
    else if (current === '--inject-ticket-event') out.injectTicketEvent = true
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

function parseJson(text, fallback = {}) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'sub2api-payment-page-qa-'))
}

function buildFetch() {
  const users = {
    'user-token': { id: 101, username: 'user-token', email: 'user@example.com', role: 'user', status: 'active' },
    'admin-token': { id: 900, username: 'admin-token', email: 'admin@example.com', role: 'admin', status: 'active' },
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

function buildAdminClient(calls) {
  return {
    async createAndRedeemBalance(input) {
      calls.push(input)
      const targetOrderId = globalThis.__qaFailOnceOrderId
      if (targetOrderId && input.orderId === targetOrderId && input.attempt === 1) {
        throw Object.assign(new Error('qa upstream 500'), { status: 502 })
      }
      return {
        redeem_code: {
          id: `redeem-${input.orderId}-${input.attempt}`,
          code: `ticket_recharge_${input.orderId}`,
        },
        attempt: input.attempt,
      }
    },
  }
}

async function startServer(args) {
  const root = tempDir()
  const dbFile = join(root, 'tickets.sqlite')
  const store = new TicketStore(dbFile)
  const calls = []
  const admin = actor('admin')
  const user = actor('user')
  const plan = store.createRechargePlan(admin, {
    title: '支付 1 CNY 到账 10 USD',
    payment_amount: 1,
    payment_currency: 'CNY',
    credit_amount: 10,
    credit_currency: 'USD',
    instructions: 'QA 拆分金额：支付 1 CNY，实际到账 10 USD。',
    enabled: true,
    sort_order: 1,
    qr_image: { name: 'fixed-50-qr.png', type: 'image/png', content: qrBuffer },
  })
  if (plan.error) throw new Error(plan.error)
  const rejectOrder = createSubmittedOrder(store, user, plan.plan.id, 'QA-REJECT-REF-001')
  const retryOrder = createSubmittedOrder(store, user, plan.plan.id, 'QA-RETRY-REF-001')
  const approveOrder = createSubmittedOrder(store, user, plan.plan.id, 'QA-APPROVE-REF-001')
  globalThis.__qaFailOnceOrderId = retryOrder.id

  const server = createTicketServer({
    store,
    publicDir: join(process.cwd(), 'public'),
    sub2apiBaseUrl: 'http://sub2api.local',
    fetchImpl: buildFetch(),
    rechargeConfig: {
      enabled: true,
      adminApiKey: 'qa-admin-key',
      proofImageMaxBytes: 10 * 1024 * 1024,
      qrImageMaxBytes: 2 * 1024 * 1024,
    },
    sub2apiAdminClient: buildAdminClient(calls),
    publicBasePath: publicBasePathFor(args.basePath),
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { root, dbFile, server, port: server.address().port, store, plan: plan.plan, rejectOrder, retryOrder, approveOrder, calls }
}

function createSubmittedOrder(store, user, planId, reference) {
  const order = store.createRechargeOrder(user, planId)
  if (order.error) throw new Error(order.error)
  const proof = store.attachRechargeProof(user, order.order.id, {
    payment_reference: reference,
    proof: { name: 'proof.png', type: 'image/png', content: proofBuffer },
  })
  if (proof.error) throw new Error(proof.error)
  return proof.order
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  })
  const text = await res.text()
  const data = parseJson(text, { text })
  if (!res.ok) throw new Error(`请求失败 ${res.status}: ${url}: ${text}`)
  return data
}

async function createTicketThroughApi(port, token, title) {
  return requestJson(`http://127.0.0.1:${port}/api/tickets?token=${token}`, {
    method: 'POST',
    body: JSON.stringify({
      title,
      category: 'api',
      priority: 'normal',
      content: '用于验证支付页忽略工单事件。',
    }),
  })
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
      body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': { args: ['-headless'] } } } }),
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
        await driver.command('/window/rect', { method: 'POST', body: JSON.stringify({ width: params.width, height: params.height, x: 0, y: 0 }) })
        return {}
      }
      if (method === 'Page.navigate') {
        await driver.command('/url', { method: 'POST', body: JSON.stringify({ url: params.url }) })
        return {}
      }
      if (method === 'Runtime.evaluate') {
        const result = await driver.command('/execute/sync', { method: 'POST', body: JSON.stringify({ script: `return (${params.expression})`, args: [] }) })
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
  await evaluate(page, `(() => { document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', inline: 'nearest' }); return true })()`)
  const element = await page.driver.command('/element', { method: 'POST', body: JSON.stringify({ using: 'css selector', value: selector }) })
  const elementId = element.value?.['element-6066-11e4-a52e-4f735466cecf'] || element.value?.ELEMENT
  if (!elementId) throw new Error(`Element id unavailable for ${selector}`)
  try {
    await page.driver.command(`/element/${elementId}/click`, { method: 'POST', body: '{}' })
  } catch {
    await evaluate(page, `(() => { document.querySelector(${JSON.stringify(selector)}).click(); return true })()`)
  }
}

async function clickAdminOrderByText(page, text) {
  await waitFor(page, `(() => Array.from(document.querySelectorAll('[data-admin-order-id]')).some((button) => button.textContent.includes(${JSON.stringify(text)})))()`)
  const orderId = await evaluate(page, `(() => {
    return Array.from(document.querySelectorAll('[data-admin-order-id]')).find((button) => button.textContent.includes(${JSON.stringify(text)}))?.dataset.adminOrderId || ''
  })()`)
  if (!orderId) throw new Error(`Admin order row not found for ${text}`)
  await evaluate(page, `(() => {
    const button = document.querySelector(${JSON.stringify(`[data-admin-order-id="${orderId}"]`)})
    button.scrollIntoView({ block: 'center', inline: 'nearest' })
    button.click()
    return true
  })()`)
  await waitFor(page, `document.querySelector('.admin-recharge-detail')?.innerText.includes(${JSON.stringify(text)})`)
}

async function typeValue(page, selector, value) {
  await waitFor(page, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
  await evaluate(page, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
}

async function attachPng(page, selector, fileName, bytesBase64) {
  await waitFor(page, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
  await evaluate(page, `
    (async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(bytesBase64)}), (char) => char.charCodeAt(0))
      const file = new File([bytes], ${JSON.stringify(fileName)}, { type: 'image/png' })
      const input = document.querySelector(${JSON.stringify(selector)})
      const transfer = new DataTransfer()
      transfer.items.add(file)
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 250))
      return true
    })()
  `)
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

async function screenshot(page, path) {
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
  await waitFor(page, 'document.body.innerText.includes("支付/充值系统")')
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

async function assertNoTicketUi(page) {
  const clean = await evaluate(page, `(() => {
    const pattern = new RegExp(${JSON.stringify(paymentWords)})
    return !pattern.test(document.body.innerText) && !document.querySelector('#ticketBoard, #ticketList, #newTicketToggle')
  })()`)
  if (!clean) throw new Error('Payment page rendered ticket controls')
}

async function assertRevenueLinkPreservesToken(page) {
  const link = await evaluate(page, 'document.querySelector("#revenueStatsLink")?.href || ""')
  const parsed = new URL(link)
  const expectedPath = `${publicBasePathFor(parsed.pathname)}/revenue`
  if (parsed.pathname !== expectedPath) throw new Error(`Revenue link used unexpected path: ${link}`)
  for (const [key, value] of [['token', 'user-token'], ['theme', 'light'], ['lang', 'zh'], ['ui_mode', 'embedded']]) {
    if (parsed.searchParams.get(key) !== value) throw new Error(`Revenue link did not preserve ${key}: ${link}`)
  }
}

async function selectedPlanHasQr(page) {
  const hasQr = await evaluate(page, `Boolean(document.querySelector('.recharge-selected .recharge-qr'))`)
  if (!hasQr) throw new Error('Selected split payment plan did not render QR image')
}

async function injectTicketEventNoop(page, port) {
  await delay(700)
  const beforeSnapshot = await evaluate(page, `(() => {
    const selected = document.querySelector('.recharge-order-head')?.closest('.recharge-selected')?.innerText || ''
    const selectedOrder = document.querySelector('.recharge-selected .recharge-order-head strong')?.textContent?.trim() || ''
    const selectedStatus = document.querySelector('.recharge-selected .badge')?.textContent?.trim() || ''
    const historyIds = Array.from(document.querySelectorAll('[data-order-id]')).map((node) => node.dataset.orderId).sort()
    return { selected, selectedOrder, selectedStatus, historyIds }
  })()`)
  await trackFetches(page, 'ticket-event-on-payment-page')
  await createTicketThroughApi(port, 'user-token', 'QA 反向 SSE 工单样本')
  await delay(500)
  const fetches = await stopFetchTracking(page)
  const ticketFetch = fetches.find((url) => /\/api\/tickets/.test(url))
  if (ticketFetch) throw new Error(`Payment page fetched ticket endpoint after ticket SSE: ${ticketFetch}`)
  await assertNoTicketUi(page)
  const paymentStateOk = await evaluate(page, `(() => {
    const selected = document.querySelector('.recharge-order-head')?.closest('.recharge-selected')?.innerText || ''
    const selectedOrder = document.querySelector('.recharge-selected .recharge-order-head strong')?.textContent?.trim() || ''
    const selectedStatus = document.querySelector('.recharge-selected .badge')?.textContent?.trim() || ''
    const historyIds = Array.from(document.querySelectorAll('[data-order-id]')).map((node) => node.dataset.orderId).sort()
    const current = { selected, selectedOrder, selectedStatus, historyIds }
    return Boolean(document.querySelector('#rechargePanel')) && JSON.stringify(current) === ${JSON.stringify(JSON.stringify(beforeSnapshot))}
  })()`)
  if (!paymentStateOk) throw new Error('Payment page changed visible payment state after ticket SSE')
  await click(page, '#refreshUserRechargeBtn')
  await waitFor(page, 'document.body.innerText.includes("支付 1 CNY") && document.body.innerText.includes("到账 10 USD")')
}

async function assertMobileFits(page) {
  const fits = await evaluate(page, `(() => {
    const width = Math.max(document.documentElement.clientWidth, window.innerWidth || 0)
    const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0)
    const clipped = Array.from(document.querySelectorAll('.panel, .recharge-selected, .admin-recharge-column')).some((el) => {
      const rect = el.getBoundingClientRect()
      return rect.right > width + 1 || rect.left < -1
    })
    return scrollWidth <= width + 1 && !clipped
  })()`)
  if (!fits) throw new Error('Mobile payment layout overflowed or clipped')
}

async function runUserFlow(page, port, screenshotPath, args) {
  const url = `http://127.0.0.1:${port}${args.basePath}?token=user-token&theme=light&lang=zh&ui_mode=embedded`
  await navigate(page, url, { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  await startRequestTracking(page, 'payment-user')
  await waitFor(page, 'document.body.innerText.includes("支付 1 CNY") && document.body.innerText.includes("到账 10 USD")')
  await assertNoTicketUi(page)
  await assertRevenueLinkPreservesToken(page)
  const noAmountInput = await evaluate(page, `!Array.from(document.querySelectorAll('input')).some((input) => /amount|金额|面额/i.test(input.name || input.id || input.placeholder || ''))`)
  if (!noAmountInput) throw new Error('User page exposed arbitrary amount input')
  await click(page, '.recharge-plan')
  await selectedPlanHasQr(page)
  await click(page, '#submitRechargeBtn')
  await waitFor(page, 'document.querySelector("#toast")?.innerText.includes("请上传付款截图")')
  await attachPng(page, '#rechargeProofInput', 'proof.png', proofBuffer.toString('base64'))
  await waitFor(page, 'document.querySelector(".recharge-proof-preview img")')
  await click(page, '#submitRechargeBtn')
  await waitFor(page, 'document.querySelector(".recharge-history-list")?.innerText.includes("submitted")')
  const injected = await evaluate(page, 'Boolean(window.__qaInjected || document.querySelector("img[onerror]"))')
  if (injected) throw new Error('Payment reference was not safely escaped')
  const submittedOrder = await evaluate(page, `(() => {
    const orderId = document.querySelector('.recharge-selected .recharge-order-head strong')?.textContent?.trim() || ''
    const text = document.querySelector('.recharge-selected')?.innerText || ''
    const reference = text.match(/AUTO-[A-Za-z0-9-]+/)?.[0] || ''
    return { orderId, reference }
  })()`)
  if (args.injectTicketEvent) await injectTicketEventNoop(page, port)
  await assertNoTicketUi(page)
  await screenshot(page, screenshotPath)
  await stopRequestTracking(page, args)
  return { url, submittedOrder }
}

async function createPlanThroughUi(page) {
  await click(page, '#resetAdminRechargePlanBtn')
  await typeValue(page, '#adminRechargePlanTitle', '支付 1 CNY 到账 10 USD')
  await typeValue(page, '#adminRechargePlanPaymentAmount', '1')
  await typeValue(page, '#adminRechargePlanPaymentCurrency', 'CNY')
  await typeValue(page, '#adminRechargePlanCreditAmount', '10')
  await typeValue(page, '#adminRechargePlanCreditCurrency', 'USD')
  await typeValue(page, '#adminRechargePlanSort', '8')
  await typeValue(page, '#adminRechargePlanInstructions', 'QA 拆分金额付款说明')
  await attachPng(page, '#adminRechargePlanQrInput', 'admin-qr.png', qrBuffer.toString('base64'))
  await waitFor(page, 'document.body.innerText.includes("admin-qr.png")')
  await click(page, '#saveAdminRechargePlanBtn')
  await waitFor(page, 'document.body.innerText.includes("充值方案已创建") && document.body.innerText.includes("支付 1 CNY") && document.body.innerText.includes("到账 10 USD")')
  await click(page, '#toggleAdminRechargePlanBtn')
  await waitFor(page, 'document.body.innerText.includes("方案已停用") && document.querySelector("#toggleAdminRechargePlanBtn")?.innerText.includes("启用方案")')
  await click(page, '#toggleAdminRechargePlanBtn')
  await waitFor(page, 'document.body.innerText.includes("方案已启用") && document.querySelector("#toggleAdminRechargePlanBtn")?.innerText.includes("停用方案")')
}

async function runAdminFlow(page, port, screenshotPath, args) {
  const url = `http://127.0.0.1:${port}${args.basePath}?token=admin-token&theme=dark&lang=zh&ui_mode=embedded`
  const approveReference = args.approveReference || (args.role === 'admin' ? 'QA-APPROVE-REF-001' : 'QA-PAY-REF-NEW')
  await navigate(page, url, { width: 1280, height: 940, deviceScaleFactor: 1, mobile: false })
  await startRequestTracking(page, 'payment-admin')
  await waitFor(page, 'document.body.innerText.includes("充值管理") && document.body.innerText.includes("订单管理")')
  await assertNoTicketUi(page)
  await createPlanThroughUi(page)
  await click(page, '[data-admin-view="orders"]')
  await waitFor(page, 'document.body.innerText.includes("查看付款凭证")')

  await waitFor(page, 'document.body.innerText.includes("QA-REJECT-REF-001")')
  await typeValue(page, '#adminRechargeSearch', 'QA-REJECT-REF-001')
  await click(page, '#applyAdminRechargeFiltersBtn')
  await clickAdminOrderByText(page, 'QA-REJECT-REF-001')
  await waitFor(page, 'document.body.innerText.includes("QA-REJECT-REF-001") && document.querySelector(".admin-proof-box img")')
  await click(page, '#rejectRechargeOrderBtn')
  await waitFor(page, 'document.querySelector("#toast")?.innerText.includes("请填写拒绝原因")')
  await typeValue(page, '#adminRechargeRejectReason', '<b>资料不一致</b>')
  await click(page, '#rejectRechargeOrderBtn')
  await waitFor(page, 'document.body.innerText.includes("rejected") && document.body.innerText.includes("<b>资料不一致</b>")')

  await typeValue(page, '#adminRechargeSearch', 'QA-RETRY-REF-001')
  await click(page, '#applyAdminRechargeFiltersBtn')
  await clickAdminOrderByText(page, 'QA-RETRY-REF-001')
  await waitFor(page, 'document.body.innerText.includes("QA-RETRY-REF-001")')
  await evaluate(page, '(() => { window.confirm = () => true; return true })()')
  await typeValue(page, '#adminRechargeReviewNote', 'QA 首次失败')
  await click(page, '#approveRechargeOrderBtn')
  await waitFor(page, 'document.body.innerText.includes("credit_failed") && document.body.innerText.includes("qa upstream 500")')
  await typeValue(page, '#adminRechargeReviewNote', 'QA 重试成功')
  await click(page, '#retryRechargeOrderBtn')
  await waitFor(page, 'document.body.innerText.includes("credited")')

  await typeValue(page, '#adminRechargeSearch', approveReference)
  await click(page, '#applyAdminRechargeFiltersBtn')
  await clickAdminOrderByText(page, approveReference)
  await waitFor(page, `document.body.innerText.includes(${JSON.stringify(approveReference)})`)
  await typeValue(page, '#adminRechargeReviewNote', 'QA 确认到账')
  await click(page, '#approveRechargeOrderBtn')
  await waitFor(page, 'document.body.innerText.includes("credited")')
  const secretLeak = await evaluate(page, '/qa-admin-key|x-api-key|SUB2API_ADMIN_API_KEY/.test(document.body.innerText)')
  if (secretLeak) throw new Error('Admin UI exposed secret-like text')
  await assertNoTicketUi(page)
  await screenshot(page, screenshotPath)
  await stopRequestTracking(page, args)
  return { url }
}

async function runMobileFlow(page, port, screenshotPath) {
  const url = `http://127.0.0.1:${port}/payments?token=admin-token&theme=light&lang=zh&ui_mode=embedded`
  await navigate(page, url, { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await waitFor(page, 'document.body.innerText.includes("支付 1 CNY") && document.body.innerText.includes("到账 10 USD") && document.body.innerText.includes("充值管理")')
  await assertNoTicketUi(page)
  await assertMobileFits(page)
  await screenshot(page, screenshotPath)
  return { url }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  mkdirSync(evidenceDir, { recursive: true })
  const screenshots = {
    user: join(evidenceDir, 'task-4-payments-user.png'),
    admin: join(evidenceDir, 'task-4-payments-admin.png'),
    mobile: join(evidenceDir, 'task-4-payments-mobile-390x844.png'),
  }
  const { root, dbFile, server, port, store, plan, rejectOrder, retryOrder, approveOrder, calls } = await startServer(args)
  let browser
  let page
  try {
    browser = await openFirefoxWebDriver()
    page = createFirefoxPage(browser)
    if (args.role === 'user' || args.action === 'submit-proof') {
      const user = await runUserFlow(page, port, args.screenshot || screenshots.user, args)
      console.log(JSON.stringify({
        ok: true,
        role: 'user',
        action: 'submit-proof',
        port,
        temp_db: dbFile,
        plan_id: plan.id,
        url: user.url,
        screenshot: args.screenshot || screenshots.user,
        browser: 'firefox-geckodriver',
        injected_ticket_event: args.injectTicketEvent,
        deployment_safety: 'temp sqlite, random port, mock auth, mock Sub2API, synthetic QR/proof images',
        cleanup: 'server closed, webdriver closed, temp dir removed in finally',
      }, null, 2))
      return
    }
    if (args.role === 'admin' || args.action === 'approve-reject-retry') {
      const admin = await runAdminFlow(page, port, args.screenshot || screenshots.admin, args)
      const retryCalls = calls.filter((call) => call.orderId === retryOrder.id).length
      const approvedSeedCalls = calls.filter((call) => call.orderId === approveOrder.id).length
      if (approvedSeedCalls !== 1) throw new Error(`Expected exactly one Sub2API call for approved seeded order, got ${approvedSeedCalls}`)
      if (retryCalls !== 2) throw new Error(`Expected retry order to call Sub2API twice, got ${retryCalls}`)
      console.log(JSON.stringify({
        ok: true,
        role: 'admin',
        action: 'approve-reject-retry',
        port,
        temp_db: dbFile,
        plan_id: plan.id,
        reject_order_id: rejectOrder.id,
        retry_order_id: retryOrder.id,
        approve_order_id: approveOrder.id,
        sub2api_calls: calls.length,
        approved_seed_calls: approvedSeedCalls,
        retry_calls: retryCalls,
        url: admin.url,
        screenshot: args.screenshot || screenshots.admin,
        browser: 'firefox-geckodriver',
        injected_ticket_event: args.injectTicketEvent,
        deployment_safety: 'temp sqlite, random port, mock auth, mock Sub2API, synthetic QR/proof images',
        cleanup: 'server closed, webdriver closed, temp dir removed in finally',
      }, null, 2))
      return
    }
    const user = await runUserFlow(page, port, screenshots.user, args)
    const admin = await runAdminFlow(page, port, args.screenshot || screenshots.admin, { ...args, approveReference: user.submittedOrder.reference || user.submittedOrder.orderId })
    const mobile = await runMobileFlow(page, port, screenshots.mobile)
    const approvedNewCalls = calls.filter((call) => call.notes.includes('QA 确认到账')).length
    const retryCalls = calls.filter((call) => call.orderId === retryOrder.id).length
    if (approvedNewCalls !== 1) throw new Error(`Expected exactly one Sub2API call for approved new order, got ${approvedNewCalls}`)
    if (retryCalls !== 2) throw new Error(`Expected retry order to call Sub2API twice, got ${retryCalls}`)
    console.log(JSON.stringify({
      ok: true,
      port,
      temp_db: dbFile,
      plan_id: plan.id,
      reject_order_id: rejectOrder.id,
      retry_order_id: retryOrder.id,
      approve_order_id: approveOrder.id,
      sub2api_calls: calls.length,
      approved_new_calls: approvedNewCalls,
      retry_calls: retryCalls,
      urls: { user: user.url, admin: admin.url, mobile: mobile.url },
      screenshots,
      browser: 'firefox-geckodriver',
      injected_ticket_event: args.injectTicketEvent,
      deployment_safety: 'temp sqlite, random port, mock auth, mock Sub2API, synthetic QR/proof images',
      cleanup: 'server closed, webdriver closed, temp dir removed in finally',
    }, null, 2))
  } catch (error) {
    const location = page ? await evaluate(page, 'location.href').catch(() => '') : ''
    const body = page ? await evaluate(page, 'document.body?.innerText?.slice(0, 2200) || ""').catch(() => '') : ''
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
    delete globalThis.__qaFailOnceOrderId
  }
}

main().catch((error) => {
  console.error(error.stack || error.message)
  process.exit(1)
})
