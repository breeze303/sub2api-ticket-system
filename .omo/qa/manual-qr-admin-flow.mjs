#!/usr/bin/env node
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { deflateSync } from 'node:zlib'
import { TicketStore } from '../../src/ticketStore.js'
import { createTicketServer } from '../../src/ticketServer.js'

const pngCrcTable = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc = pngCrcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const lengthBuffer = Buffer.alloc(4)
  lengthBuffer.writeUInt32BE(data.length, 0)
  const crcBuffer = Buffer.alloc(4)
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([lengthBuffer, typeBuffer, data, crcBuffer])
}

function buildVisiblePngBuffer(width = 320, height = 180) {
  const rows = []
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4)
    row[0] = 0
    for (let x = 0; x < width; x += 1) {
      const offset = 1 + x * 4
      const checker = ((x >> 4) + (y >> 4)) & 1
      const band = y > height / 3 && y < height * 2 / 3 && x > width / 4 && x < width * 3 / 4
      const color = band
        ? [31, 41, 55]
        : checker
          ? [37, 99, 235]
          : [20, 184, 166]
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
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'binary'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const validPngBuffer = buildVisiblePngBuffer()

function parseArgs(argv) {
  const out = {
    action: 'approve',
    screenshot: '',
    paymentReference: 'QA-PAY-REF-001',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const current = argv[i]
    if (current === '--action') out.action = argv[++i] || out.action
    else if (current === '--screenshot') out.screenshot = argv[++i] || ''
    else if (current === '--payment-reference') out.paymentReference = argv[++i] || out.paymentReference
  }
  return out
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'sub2api-ticket-admin-qa-'))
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
  }
  return async (_url, options = {}) => {
    const token = String(options.headers?.Authorization || '').replace(/^Bearer\s+/i, '')
    const user = users[token]
    if (!user) return new Response(JSON.stringify({ code: 401, message: 'invalid token' }), { status: 401 })
    return new Response(JSON.stringify({ code: 0, data: user }), { status: 200 })
  }
}

function buildAdminClient(mode, calls) {
  return {
    async createAndRedeemBalance(input) {
      calls.push(input)
      if (mode === 'retry' && calls.length === 1) {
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

function actor(role) {
  return role === 'admin'
    ? { id: '900', name: 'admin-token', email: 'admin@example.com', role: 'admin' }
    : { id: '101', name: 'user-token', email: 'user@example.com', role: 'user' }
}

async function startServer(args) {
  const root = tempDir()
  const dbFile = join(root, 'tickets.sqlite')
  const store = new TicketStore(dbFile)
  const calls = []
  const admin = actor('admin')
  const user = actor('user')
  const planResult = store.createRechargePlan(admin, {
    title: '支付 1 CNY 到账 10 USD',
    payment_amount: 1,
    payment_currency: 'CNY',
    credit_amount: 10,
    credit_currency: 'USD',
    instructions: '请支付 1 CNY，提交交易号和付款截图，审核后到账 10 USD。',
    enabled: true,
    sort_order: 1,
    qr_image: {
      name: 'synthetic-qr.png',
      type: 'image/png',
      content: validPngBuffer,
    },
  })
  if (planResult.error) throw new Error(planResult.error)
  const orderResult = store.createRechargeOrder(user, planResult.plan.id)
  if (orderResult.error) throw new Error(orderResult.error)
  const proofResult = store.attachRechargeProof(user, orderResult.order.id, {
    payment_reference: args.paymentReference,
    proof: {
      name: 'proof.png',
      type: 'image/png',
      content: validPngBuffer,
    },
  })
  if (proofResult.error) throw new Error(proofResult.error)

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
    sub2apiAdminClient: buildAdminClient(args.action, calls),
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { root, dbFile, server, port: server.address().port, store, plan: planResult.plan, order: proofResult.order, calls }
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
  const element = await page.driver.command('/element', {
    method: 'POST',
    body: JSON.stringify({ using: 'css selector', value: selector }),
  })
  const elementId = element.value?.['element-6066-11e4-a52e-4f735466cecf'] || element.value?.ELEMENT
  if (!elementId) throw new Error(`Element id unavailable for ${selector}`)
  await page.driver.command(`/element/${elementId}/click`, { method: 'POST', body: '{}' })
}

async function typeValue(page, selector, value) {
  await waitFor(page, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
  await evaluate(page, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
}

async function attachSyntheticQr(page) {
  await evaluate(page, `
    (async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(validPngBuffer.toString('base64'))}), (c) => c.charCodeAt(0))
      const file = new File([bytes], 'admin-qr.png', { type: 'image/png' })
      const input = document.querySelector('#adminRechargePlanQrInput')
      const transfer = new DataTransfer()
      transfer.items.add(file)
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 150))
      return true
    })()
  `)
}

async function scrollIntoView(page, selector) {
  await waitFor(page, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
  await evaluate(page, `(() => { document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', inline: 'nearest' }); return true })()`)
}

async function assertVisibleInViewport(page, selector) {
  await waitFor(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 &&
      rect.bottom > 0 && rect.right > 0 &&
      rect.top < window.innerHeight && rect.left < window.innerWidth
  })()`)
}

async function screenshot(page, path) {
  if (!path) return
  const capture = await page.send('Page.captureScreenshot')
  writeFileSync(path, Buffer.from(capture.data, 'base64'))
}

async function navigateAdmin(page, port) {
  const url = `http://127.0.0.1:${port}/?token=admin-token&theme=dark&lang=zh&ui_mode=embedded`
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await page.send('DOM.enable')
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 920, deviceScaleFactor: 1, mobile: false })
  await page.send('Page.navigate', { url })
  await waitFor(page, `location.href.startsWith(${JSON.stringify(url)})`)
  await waitFor(page, 'document.readyState === "complete"')
  await waitFor(page, 'document.body.innerText.includes("工单队列")')
  await click(page, '#adminToolsToggle')
  await waitFor(page, 'document.body.innerText.includes("二维码方案") && document.body.innerText.includes("充值审核")')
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
  await attachSyntheticQr(page)
  await waitFor(page, 'document.body.innerText.includes("admin-qr.png")')
  await click(page, '#saveAdminRechargePlanBtn')
  await waitFor(page, 'document.body.innerText.includes("充值方案已创建") && document.body.innerText.includes("支付 1 CNY") && document.body.innerText.includes("到账 10 USD")')
  await click(page, '#toggleAdminRechargePlanBtn')
  await waitFor(page, 'document.body.innerText.includes("方案已停用") && document.querySelector("#toggleAdminRechargePlanBtn")?.innerText.includes("启用方案")')
  await click(page, '#toggleAdminRechargePlanBtn')
  await waitFor(page, 'document.body.innerText.includes("方案已启用") && document.querySelector("#toggleAdminRechargePlanBtn")?.innerText.includes("停用方案")')
}

async function runApprove(page) {
  await createPlanThroughUi(page)
  await waitFor(page, 'document.body.innerText.includes("QA-PAY-REF-001")')
  await scrollIntoView(page, '.admin-proof-box img')
  await assertVisibleInViewport(page, '.admin-proof-box img')
  await scrollIntoView(page, '#approveRechargeOrderBtn')
  await assertVisibleInViewport(page, '#approveRechargeOrderBtn')
  const beforeConfirm = await evaluate(page, `(() => { window.__confirmMessage = ''; window.confirm = (message) => { window.__confirmMessage = message; return true }; return true })()`)
  if (!beforeConfirm) throw new Error('Could not install confirm hook')
  await typeValue(page, '#adminRechargeReviewNote', 'QA 确认到账')
  await click(page, '#approveRechargeOrderBtn')
  await waitFor(page, 'document.body.innerText.includes("已到账") || document.body.innerText.includes("充值已审核并发放")')
  await scrollIntoView(page, '.admin-proof-box img')
  await assertVisibleInViewport(page, '.admin-proof-box img')
  const confirmMessage = await evaluate(page, 'window.__confirmMessage || ""')
  if (!/确定审核通过订单/.test(confirmMessage)) throw new Error(`Missing approval confirmation: ${confirmMessage}`)
}

async function runRejectWithoutReason(page) {
  await waitFor(page, 'document.body.innerText.includes("QA-PAY-REF-001")')
  await scrollIntoView(page, '#rejectRechargeOrderBtn')
  await assertVisibleInViewport(page, '#rejectRechargeOrderBtn')
  await click(page, '#rejectRechargeOrderBtn')
  await waitFor(page, 'document.querySelector("#toast") && document.querySelector("#toast").innerText.includes("请填写拒绝原因")')
  await scrollIntoView(page, '#rejectRechargeOrderBtn')
  await assertVisibleInViewport(page, '#rejectRechargeOrderBtn')
  const rejected = await evaluate(page, 'document.body.innerText.includes("已拒绝")')
  if (rejected) throw new Error('Reject without reason changed order state')
}

async function runRetry(page) {
  await waitFor(page, 'document.body.innerText.includes("QA-PAY-REF-001")')
  await evaluate(page, `(() => { window.confirm = () => true; return true })()`)
  await scrollIntoView(page, '#approveRechargeOrderBtn')
  await assertVisibleInViewport(page, '#approveRechargeOrderBtn')
  await typeValue(page, '#adminRechargeReviewNote', 'QA 首次失败')
  await click(page, '#approveRechargeOrderBtn')
  await waitFor(page, 'document.body.innerText.includes("发放失败") && document.body.innerText.includes("qa upstream 500")')
  await scrollIntoView(page, '#retryRechargeOrderBtn')
  await assertVisibleInViewport(page, '#retryRechargeOrderBtn')
  await typeValue(page, '#adminRechargeReviewNote', 'QA 重试')
  await click(page, '#retryRechargeOrderBtn')
  await waitFor(page, 'document.body.innerText.includes("已到账") || document.body.innerText.includes("已重新发放")')
  await scrollIntoView(page, '.admin-proof-box img')
  await assertVisibleInViewport(page, '.admin-proof-box img')
}

async function runScenario({ page, port, args }) {
  await navigateAdmin(page, port)
  if (args.action === 'approve') await runApprove(page)
  else if (args.action === 'reject-without-reason') await runRejectWithoutReason(page)
  else if (args.action === 'retry') await runRetry(page)
  else throw new Error(`Unknown action: ${args.action}`)
  const secretLeak = await evaluate(page, '/qa-admin-key|x-api-key|SUB2API_ADMIN_API_KEY/.test(document.body.innerText)')
  if (secretLeak) throw new Error('Admin UI exposed secret-like text')
  if (args.screenshot) await screenshot(page, args.screenshot)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { root, dbFile, server, port, plan, order, calls } = await startServer(args)
  let browser
  let page
  try {
    browser = await openFirefoxWebDriver()
    page = createFirefoxPage(browser)
    await runScenario({ page, port, args })
    console.log(JSON.stringify({
      ok: true,
      action: args.action,
      port,
      temp_db: dbFile,
      plan_id: plan.id,
      order_id: order.id,
      sub2api_calls: calls.length,
      screenshot: args.screenshot,
      browser: 'firefox-geckodriver',
      deployment_safety: 'temp sqlite, random port, mock auth, synthetic images',
    }, null, 2))
  } catch (error) {
    const location = page ? await evaluate(page, 'location.href').catch(() => '') : ''
    const body = page ? await evaluate(page, 'document.body?.innerText?.slice(0, 1400) || ""').catch(() => '') : ''
    console.error(JSON.stringify({ browser_location: location, browser_body: body }, null, 2))
    throw error
  } finally {
    await page?.close?.()
    await new Promise((resolve) => server.close(resolve))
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
