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
    planTitle: '支付 1 CNY 到账 10 USD',
    reference: 'QA-REF-001',
    expectProofError: false,
    mobile: false,
    screenshot: '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const current = argv[i]
    if (current === '--plan-title') out.planTitle = argv[++i] || out.planTitle
    else if (current === '--reference') out.reference = argv[++i] || out.reference
    else if (current === '--expect-proof-error') out.expectProofError = true
    else if (current === '--mobile') out.mobile = true
    else if (current === '--screenshot') out.screenshot = argv[++i] || ''
  }
  return out
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'sub2api-ticket-qa-'))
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
    if (!user) {
      return new Response(JSON.stringify({ code: 401, message: 'invalid token' }), { status: 401 })
    }
    return new Response(JSON.stringify({ code: 0, data: user }), { status: 200 })
  }
}

function buildAdminClient() {
  return {
    async createAndRedeemBalance(input) {
      return {
        redeem_code: {
          id: `redeem-${input.orderId}`,
          code: `ticket_recharge_${input.orderId}`,
        },
        attempt: input.attempt,
      }
    },
  }
}

async function startServer() {
  const root = tempDir()
  const dbFile = join(root, 'tickets.sqlite')
  const store = new TicketStore(dbFile)
  const admin = {
    id: '900',
    name: 'admin-token',
    email: 'admin@example.com',
    role: 'admin',
  }
  const planResult = store.createRechargePlan(admin, {
    title: startServer.planTitle,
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
    sub2apiAdminClient: buildAdminClient(),
  })

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  return { root, dbFile, server, port, store, plan: planResult.plan }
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
  if (!res.ok) {
    throw new Error(`请求失败 ${res.status}: ${url}: ${text}`)
  }
  return data
}

async function openFirefoxWebDriver() {
  const geckodriver = process.env.GECKODRIVER_BIN || '/snap/bin/geckodriver'
  if (!existsSync(geckodriver)) throw new Error(`geckodriver not found at ${geckodriver}`)
  const child = spawn(geckodriver, ['--host', '127.0.0.1', '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString()
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString()
  })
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
            'moz:firefoxOptions': {
              args: ['-headless'],
            },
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
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        delay(1500),
      ])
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
          body: JSON.stringify({
            width: params.width,
            height: params.height,
            x: 0,
            y: 0,
          }),
        })
        return {}
      }
      if (method === 'Page.navigate') {
        await driver.command('/url', {
          method: 'POST',
          body: JSON.stringify({ url: params.url }),
        })
        return {}
      }
      if (method === 'Runtime.evaluate') {
        const result = await driver.command('/execute/sync', {
          method: 'POST',
          body: JSON.stringify({
            script: `return (${params.expression})`,
            args: [],
          }),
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

async function evaluate(page, expression, awaitPromise = true) {
  const result = await page.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
  })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || 'browser evaluation failed')
  }
  return result.result?.value
}

async function waitFor(page, expression, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const result = await evaluate(page, expression).catch(() => false)
    if (result) return result
    await delay(100)
  }
  throw new Error(`Timeout waiting for: ${expression}`)
}

async function click(page, selector) {
  await waitFor(page, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
  await evaluate(page, `document.querySelector(${JSON.stringify(selector)}).click()`)
}

async function typeValue(page, selector, value) {
  await waitFor(page, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
  await evaluate(page, `
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      el.value = ${JSON.stringify(value)}
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()
  `)
}

async function attachSyntheticProof(page, fileName = 'proof.png') {
  await evaluate(page, `
    (async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(validPngBase64)}), (c) => c.charCodeAt(0))
      const file = new File([bytes], ${JSON.stringify(fileName)}, { type: 'image/png' })
      const input = document.querySelector('#rechargeProofInput')
      const transfer = new DataTransfer()
      transfer.items.add(file)
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 150))
      return true
    })()
  `)
}

async function screenshot(page, path) {
  if (!path) return
  const capture = await page.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
  })
  writeFileSync(path, Buffer.from(capture.data, 'base64'))
}

async function runBrowserScenario({ page, url, args, proofFile }) {
  console.error('QA_STEP enable-browser')
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await page.send('DOM.enable')
  console.error('QA_STEP set-viewport')
  await page.send('Emulation.setDeviceMetricsOverride', args.mobile
    ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }
    : { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  console.error('QA_STEP navigate')
  await page.send('Page.navigate', { url })
  await waitFor(page, `location.href.startsWith(${JSON.stringify(url)})`)
  console.error('QA_STEP wait-ready')
  await waitFor(page, 'document.readyState === "complete"')
  console.error('QA_STEP wait-recharge-panel')
  await waitFor(page, 'document.querySelector(".recharge-panel") && document.body.innerText.includes("账户充值")')
  console.error('QA_STEP wait-plan')
  await waitFor(page, `document.body.innerText.includes(${JSON.stringify(args.planTitle)})`)
  const noAmountInput = await evaluate(page, `
    !Array.from(document.querySelectorAll('input')).some((input) => /amount|金额|面额/i.test(input.name || input.id || input.placeholder || ''))
  `)
  if (!noAmountInput) throw new Error('Found arbitrary amount input')
  const adminActionsAbsent = await evaluate(page, `
    !/审核通过|拒绝|重新发放|方案管理|启用|禁用/.test(document.body.innerText)
  `)
  if (!adminActionsAbsent) throw new Error('User UI exposes admin actions')

  console.error('QA_STEP create-order')
  await click(page, '.recharge-plan')
  await waitFor(page, 'document.body.innerText.includes("当前订单") && document.querySelector(".recharge-qr")')
  const orderId = await evaluate(page, 'document.querySelector(".recharge-order-head strong")?.textContent || ""')
  if (!orderId) throw new Error('Order id was not rendered after plan selection')

  if (args.expectProofError) {
    console.error('QA_STEP expect-validation')
    await click(page, '#submitRechargeBtn')
    await waitFor(page, 'document.querySelector("#toast") && !document.querySelector("#toast").classList.contains("hidden")')
    const toastText = await evaluate(page, 'document.querySelector("#toast")?.textContent || ""')
    if (!/请填写付款参考号|请上传付款截图/.test(toastText)) {
      throw new Error(`Expected Chinese validation toast, got: ${toastText}`)
    }
    const submitted = await evaluate(page, '/待审核|凭证已提交/.test(document.body.innerText)')
    if (submitted) throw new Error('Missing proof/reference flow produced submitted output')
  } else {
    console.error('QA_STEP submit-proof')
    await typeValue(page, '#rechargeReferenceInput', args.reference)
    await attachSyntheticProof(page, proofFile)
    await waitFor(page, 'document.querySelector(".recharge-proof-preview img")')
    await click(page, '#submitRechargeBtn')
    await waitFor(page, 'document.body.innerText.includes("待审核") || document.body.innerText.includes("凭证已提交")')
    const historySubmitted = await evaluate(page, `
      document.querySelector('.recharge-history-list')?.innerText.includes('待审核') === true
    `)
    if (!historySubmitted) throw new Error('Submitted order did not appear in recharge history')
  }

  if (args.mobile) {
    const fitsViewport = await evaluate(page, `
      (() => {
        const width = Math.max(document.documentElement.clientWidth, window.innerWidth || 0)
        const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0)
        document.querySelector('.recharge-panel')?.scrollIntoView({ block: 'start' })
        window.scrollBy(0, -8)
        return scrollWidth <= width + 1
      })()
    `)
    if (!fitsViewport) throw new Error('Mobile layout has horizontal overflow')
    await delay(250)
  }

  if (args.screenshot) await screenshot(page, args.screenshot)
  return { orderId }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  startServer.planTitle = args.planTitle
  const { root, server, port, dbFile, plan } = await startServer()
  let browser
  let page
  try {
    const url = `http://127.0.0.1:${port}/?token=user-token&theme=light&lang=zh&ui_mode=embedded`
    browser = await openFirefoxWebDriver()
    page = createFirefoxPage(browser)

    const proofFile = join(root, 'proof.png')
    writeFileSync(proofFile, validPngBuffer)
    let result
    try {
      result = await runBrowserScenario({ page, url, args, proofFile })
    } catch (error) {
      const location = await evaluate(page, 'location.href').catch(() => '')
      const body = await evaluate(page, 'document.body?.innerText?.slice(0, 1000) || ""').catch(() => '')
      console.error(JSON.stringify({ browser_location: location, browser_body: body }, null, 2))
      throw error
    }

    console.log(JSON.stringify({
      ok: true,
      scenario: args.expectProofError ? 'missing proof/reference blocks submission' : 'fixed plan recharge proof submit',
      server_origin: `http://127.0.0.1:${port}`,
      port,
      temp_db: dbFile,
      plan_id: plan.id,
      order_id: result.orderId,
      viewport: args.mobile ? '390x844' : '1280x900',
      screenshot: args.screenshot || '',
      browser: 'firefox-geckodriver',
      deployment_safety: 'temp sqlite, random port, mock auth, synthetic images',
    }, null, 2))
    console.log(`ARTIFACT: ${proofFile}`)
  } finally {
    await page?.close?.()
    await new Promise((resolve) => server.close(resolve))
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch (error) {
      console.error(`cleanup warning: ${error.message}`)
    }
    if (browser?.child && !browser.child.killed) browser.child.kill('SIGTERM')
    if (browser?.userDataDir) {
      try {
        rmSync(browser.userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch (error) {
        console.error(`cleanup warning: ${error.message}`)
      }
    }
  }
}

main().catch((error) => {
  console.error(error.stack || error.message)
  process.exit(1)
})
