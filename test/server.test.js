import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { TicketStore } from '../src/ticketStore.js'
import { createHandler } from '../src/ticketServer.js'

const validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

function imagePayload(overrides = {}) {
  return {
    name: 'pixel.png',
    type: 'image/png',
    data: validPngBase64,
    ...overrides,
  }
}

class MockReq extends Readable {
  constructor({ method = 'GET', url = '/', body = null, headers = {} } = {}) {
    super()
    this.method = method
    this.url = url
    this.headers = {}
    for (const [key, value] of Object.entries(headers)) {
      this.headers[key.toLowerCase()] = value
    }
    this.body = body
    this.sent = false
  }

  _read() {
    if (this.sent) {
      this.push(null)
      return
    }
    this.sent = true
    if (this.body) this.push(Buffer.from(this.body))
    this.push(null)
  }
}

class MockRes {
  constructor(resolve) {
    this.statusCode = 200
    this.headers = {}
    this.body = ''
    this.resolve = resolve
  }

  writeHead(status, headers) {
    this.statusCode = status
    this.headers = headers
  }

  end(payload) {
    this.body = payload || ''
    this.resolve(this)
  }
}

class MockStaticRes extends MockRes {
  constructor(resolve) {
    super(resolve)
    this.chunks = []
    this.events = new EventEmitter()
  }

  on(...args) {
    this.events.on(...args)
    return this
  }

  once(...args) {
    this.events.once(...args)
    return this
  }

  emit(...args) {
    return this.events.emit(...args)
  }

  removeListener(...args) {
    this.events.removeListener(...args)
    return this
  }

  write(chunk) {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    return true
  }

  end(payload) {
    if (payload) this.write(payload)
    this.body = Buffer.concat(this.chunks).toString('utf8')
    this.resolve(this)
  }
}

class MockSseRes extends EventEmitter {
  constructor(resolve) {
    super()
    this.statusCode = 200
    this.headers = {}
    this.chunks = []
    this.resolve = resolve
  }

  writeHead(status, headers) {
    this.statusCode = status
    this.headers = headers
    this.resolve(this)
  }

  write(chunk) {
    this.chunks.push(String(chunk))
    this.emit('write')
    return true
  }

  end(payload) {
    if (payload) this.write(payload)
    this.emit('close')
  }
}

function tempPath(name) {
  return join(mkdtempSync(join(tmpdir(), 'ticket-test-')), name)
}

function jsonResponse(res) {
  return JSON.parse(res.body)
}

function buildFetch() {
  const users = {
    'user-token': { id: 1, username: 'alice', email: 'alice@example.com', role: 'user', status: 'active' },
    'other-token': { id: 2, username: 'bob', email: 'bob@example.com', role: 'user', status: 'active' },
    'admin-token': { id: 9, username: 'root', email: 'root@example.com', role: 'admin', status: 'active' },
    'flag-admin-token': { id: 10, username: 'flag-admin', email: 'flag@example.com', is_admin: true, status: 'active' },
    'channel-admin-token': { id: 11, username: 'channel-admin', email: 'channel@example.com', role: 'channel_admin', status: 'active' },
  }
  return async (_url, options) => {
    const token = String(options.headers.Authorization || '').replace(/^Bearer\s+/i, '')
    const user = users[token]
    if (!user) {
      return new Response(JSON.stringify({ code: 401, message: 'invalid' }), { status: 401 })
    }
    return new Response(JSON.stringify({ code: 0, data: user }), { status: 200 })
  }
}

function buildHarness() {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const handler = createHandler({
    store,
    publicDir: join(process.cwd(), 'public'),
    sub2apiBaseUrl: 'http://sub2api.local',
    fetchImpl: buildFetch(),
  })
  return { store, handler }
}

function buildHarnessWithBasePath(publicBasePath) {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const handler = createHandler({
    store,
    publicDir: join(process.cwd(), 'public'),
    sub2apiBaseUrl: 'http://sub2api.local',
    fetchImpl: buildFetch(),
    publicBasePath,
  })
  return { store, handler }
}

function buildHarnessWithFetch(fetchImpl, options = {}) {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const handler = createHandler({
    store,
    publicDir: join(process.cwd(), 'public'),
    sub2apiBaseUrl: 'http://sub2api.local',
    fetchImpl,
    ...options,
  })
  return { store, handler }
}

function buildRechargeAdminHarness({
  adminClient = null,
  fetchImpl = buildFetch(),
  pushPlusNotifier = null,
  pushPlusToken = '',
  logger = console,
} = {}) {
  return buildHarnessWithFetch(fetchImpl, {
    rechargeConfig: {
      adminApiKey: 'test-admin-key',
      proofImageMaxBytes: 10 * 1024 * 1024,
      qrImageMaxBytes: 2 * 1024 * 1024,
    },
    sub2apiAdminClient: adminClient,
    pushPlusNotifier,
    pushPlusToken,
    logger,
  })
}

function invoke(handler, options) {
  return new Promise((resolve) => {
    const req = new MockReq(options)
    const res = new MockRes(resolve)
    handler(req, res)
  })
}

function nextTick() {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

function invokeStatic(handler, options) {
  return new Promise((resolve) => {
    const req = new MockReq(options)
    const res = new MockStaticRes(resolve)
    handler(req, res)
  })
}

function assertTicketShell(html) {
  assert.match(html, /<title>工单系统<\/title>/)
  assert.match(html, /id="ticketBoard"/)
  assert.match(html, /id="ticketForm"/)
  assert.match(html, /我的工单|工单队列/)
  assert.doesNotMatch(html, /id="rechargePanel"/)
  assert.doesNotMatch(html, /id="rechargeContent"/)
  assert.doesNotMatch(html, /id="adminRechargeTools"/)
  assert.doesNotMatch(html, /账户充值|充值历史|付款截图|付款凭证|二维码|固定面额/)
}

function assertTicketEntrypoint(html) {
  assert.match(html, /<script src="(?:\/)?(?:tickets\/)?tickets\.js" type="module"><\/script>/)
  assert.doesNotMatch(html, /<script src="\/?app\.js" type="module"><\/script>/)
}

function assertPaymentShell(html) {
  assert.match(html, /<title>支付\/充值系统<\/title>/)
  assert.match(html, /<script src="(?:\/)?(?:payments\/)?payments\.js" type="module"><\/script>/)
  assert.match(html, /id="rechargePanel"/)
  assert.match(html, /id="rechargeContent"/)
  assert.match(html, /支付\/充值系统/)
  assert.doesNotMatch(html, /管理固定面额方案并审核用户付款凭证。/)
  assert.doesNotMatch(html, /<script src="\/?app\.js" type="module"><\/script>/)
  assert.doesNotMatch(html, /id="ticketBoard"/)
  assert.doesNotMatch(html, /id="ticketForm"/)
  assert.doesNotMatch(html, /id="ticketList"/)
  assert.doesNotMatch(html, /我的工单|工单队列|新建工单|提交工单|工单详情/)
}

function assertRevenueShell(html) {
  assert.match(html, /<title>收入统计<\/title>/)
  assert.match(html, /<script src="(?:\/)?(?:revenue\/)?revenue\.js" type="module"><\/script>/)
  assert.match(html, /id="revenueContent"/)
  assert.match(html, /id="revenuePipeline"/)
  assert.match(html, /收入总览|收入管道|Top 用户/)
  assert.doesNotMatch(html, /<script src="\/?app\.js" type="module"><\/script>/)
  assert.doesNotMatch(html, /<script src="\/?tickets\.js" type="module"><\/script>/)
  assert.doesNotMatch(html, /<script src="\/?payments\.js" type="module"><\/script>/)
  assert.doesNotMatch(html, /id="ticketBoard"|id="ticketForm"|id="ticketList"/)
  assert.doesNotMatch(html, /id="rechargePanel"|id="rechargeContent"|id="adminRechargeTools"/)
  assert.doesNotMatch(html, /我的工单|工单队列|新建工单|提交工单|充值历史|付款截图|付款凭证|二维码|固定面额/)
}

function assertNoKeysDeep(value, forbiddenKeys) {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) assertNoKeysDeep(item, forbiddenKeys)
    return
  }
  for (const [key, nested] of Object.entries(value)) {
    assert.equal(forbiddenKeys.includes(key), false)
    assertNoKeysDeep(nested, forbiddenKeys)
  }
}

function seedRevenueStatsRows(store) {
  const admin = { id: '9', name: 'root', email: 'root@example.com', role: 'admin' }
  const qrImage = { original_name: 'qr.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') }
  const planCny = store.createRechargePlan(admin, {
    title: 'CNY 套餐',
    amount: 50,
    currency: 'CNY',
    enabled: true,
    sort_order: 10,
    qr_image: qrImage,
  }).plan
  const planUsd = store.createRechargePlan(admin, {
    title: 'USD 套餐',
    amount: 8,
    currency: 'USD',
    enabled: true,
    sort_order: 20,
    qr_image: qrImage,
  }).plan
  const base = {
    user_id: '10001',
    user_name: 'privacy user',
    user_email: 'privacy@example.com',
    payment_reference: 'pay-secret-reference',
    proof_image_id: 'proof-secret-image',
    admin_note: 'admin-deadbeefcafebabe SUB2API_ADMIN_API_KEY x-api-key',
    reject_reason: 'reject privacy note',
    idempotency_key: 'idem-secret-key',
    sub2api_redeem_id: 'sub2api_secret_redeem',
    sub2api_result_json: JSON.stringify({ redeem_code: 'redeem-secret-code', sub2api_token: 'sub2api_private' }),
    sub2api_error: 'sub2api_error_secret',
    credit_attempt_count: 1,
    created_at: '2026-06-01T00:00:00.000Z',
    updated_at: '2026-06-10T12:00:00.000Z',
  }
  const rows = [
    { id: 'rev-awaiting', plan: planCny, amount: 10, currency: 'CNY', status: 'awaiting_proof' },
    { id: 'rev-submitted', plan: planCny, amount: 20, currency: 'CNY', status: 'submitted', submitted_at: '2026-06-10T12:00:00.000Z' },
    { id: 'rev-approved', plan: planCny, amount: 30, currency: 'CNY', status: 'approved', approved_at: '2026-06-10T12:00:00.000Z' },
    { id: 'rev-crediting', plan: planCny, amount: 40, currency: 'CNY', status: 'crediting', crediting_at: '2026-06-10T12:00:00.000Z' },
    { id: 'rev-credited-cny', plan: planCny, amount: 50, currency: 'CNY', payment_amount: 1, payment_currency: 'CNY', credit_amount: 10, credit_currency: 'USD', status: 'credited', credited_at: '2026-06-10T12:00:00.000Z' },
    { id: 'rev-credit-failed', plan: planUsd, amount: 6, currency: 'USD', status: 'credit_failed' },
    { id: 'rev-rejected', plan: planCny, amount: 70, currency: 'CNY', status: 'rejected', rejected_at: '2026-06-10T12:00:00.000Z' },
    { id: 'rev-cancelled', plan: planUsd, amount: 7, currency: 'USD', status: 'cancelled', cancelled_at: '2026-06-10T12:00:00.000Z' },
    { id: 'rev-expired', plan: planCny, amount: 90, currency: 'CNY', status: 'expired', expired_at: '2026-06-10T12:00:00.000Z' },
    { id: 'rev-credited-usd', plan: planUsd, amount: 8.25, currency: 'USD', status: 'credited', credited_at: '2026-06-11T12:00:00.000Z' },
    { id: 'rev-credited-stale', plan: planCny, amount: 999, currency: 'CNY', status: 'credited', credited_at: '2026-05-01T00:00:00.000Z', updated_at: '2026-05-01T00:00:00.000Z' },
  ]
  const insert = store.db.prepare(`
    INSERT INTO recharge_orders (
      id, plan_id, user_id, user_name, user_email, amount, currency, payment_amount,
      payment_currency, credit_amount, credit_currency, plan_title, status,
      payment_reference, proof_image_id, admin_note, reject_reason, redeem_code,
      idempotency_key, sub2api_redeem_id, sub2api_result_json, sub2api_error,
      credit_attempt_count, created_at, updated_at, submitted_at, approved_at,
      crediting_at, credited_at, rejected_at, cancelled_at, expired_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  for (const row of rows) {
    insert.run(
      row.id,
      row.plan.id,
      base.user_id,
      base.user_name,
      base.user_email,
      row.amount,
      row.currency,
      row.payment_amount ?? row.amount,
      row.payment_currency || row.currency,
      row.credit_amount ?? row.amount,
      row.credit_currency || row.currency,
      row.plan.title,
      row.status,
      base.payment_reference,
      base.proof_image_id,
      base.admin_note,
      base.reject_reason,
      `ticket_recharge_${row.id}`,
      base.idempotency_key,
      base.sub2api_redeem_id,
      base.sub2api_result_json,
      base.sub2api_error,
      base.credit_attempt_count,
      base.created_at,
      row.updated_at || base.updated_at,
      row.submitted_at || null,
      row.approved_at || null,
      row.crediting_at || null,
      row.credited_at || null,
      row.rejected_at || null,
      row.cancelled_at || null,
      row.expired_at || null,
    )
  }
  return { planCny, planUsd }
}

function connectSse(handler, options) {
  return new Promise((resolve) => {
    const req = new MockReq(options)
    const res = new MockSseRes((resolvedRes) => resolve({ req, res: resolvedRes }))
    handler(req, res)
  })
}

function assertNoAdminSecretLeak(value, configuredKey = 'admin-deadbeefcafebabe') {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  assert.equal(text.includes('SUB2API_ADMIN_API_KEY'), false)
  assert.equal(text.includes('x-api-key'), false)
  assert.equal(text.includes('admin-'), false)
  assert.equal(text.includes(configuredKey), false)
}

function assertNoRechargeCreditAdminFields(order, forbiddenText = []) {
  for (const key of [
    'idempotency_key',
    'sub2api_redeem_id',
    'sub2api_result',
    'sub2api_error',
    'credit_attempt_count',
    'retry_eligible',
  ]) {
    assert.equal(Object.hasOwn(order, key), false)
  }
  const text = JSON.stringify(order)
  for (const value of forbiddenText) {
    assert.equal(text.includes(value), false)
  }
}

function seedOldRechargeSchema(dbPath) {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE recharge_plans (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      currency TEXT NOT NULL,
      instructions TEXT,
      qr_original_name TEXT,
      qr_mime_type TEXT NOT NULL,
      qr_size_bytes INTEGER NOT NULL,
      qr_content BLOB NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by_role TEXT NOT NULL,
      created_by_id TEXT NOT NULL,
      created_by_name TEXT,
      updated_by_role TEXT NOT NULL,
      updated_by_id TEXT NOT NULL,
      updated_by_name TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      disabled_at TEXT
    );

    CREATE TABLE recharge_orders (
      id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL REFERENCES recharge_plans(id) ON DELETE RESTRICT,
      user_id TEXT NOT NULL,
      user_name TEXT,
      user_email TEXT,
      amount REAL NOT NULL CHECK (amount > 0),
      currency TEXT NOT NULL,
      plan_title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN (
        'awaiting_proof',
        'submitted',
        'approved',
        'crediting',
        'credited',
        'rejected',
        'credit_failed',
        'cancelled',
        'expired'
      )),
      payment_reference TEXT,
      proof_image_id TEXT,
      admin_note TEXT,
      reject_reason TEXT,
      redeem_code TEXT NOT NULL UNIQUE,
      idempotency_key TEXT,
      sub2api_redeem_id TEXT,
      sub2api_result_json TEXT,
      sub2api_error TEXT,
      credit_attempt_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      submitted_at TEXT,
      approved_at TEXT,
      crediting_at TEXT,
      credited_at TEXT,
      rejected_at TEXT,
      cancelled_at TEXT,
      expired_at TEXT
    );
  `)
  db.prepare(`
    INSERT INTO recharge_plans (
      id, title, amount, currency, instructions, qr_original_name, qr_mime_type,
      qr_size_bytes, qr_content, enabled, sort_order, created_by_role, created_by_id,
      created_by_name, updated_by_role, updated_by_id, updated_by_name, created_at,
      updated_at, disabled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'old-plan',
    '旧固定 88 元',
    88,
    'CNY',
    '旧库扫码付款',
    'qr.png',
    'image/png',
    68,
    Buffer.from(validPngBase64, 'base64'),
    1,
    1,
    'admin',
    '9',
    'root',
    'admin',
    '9',
    'root',
    '2026-06-01T00:00:00.000Z',
    '2026-06-01T00:00:00.000Z',
    null,
  )
  db.prepare(`
    INSERT INTO recharge_orders (
      id, plan_id, user_id, user_name, user_email, amount, currency, plan_title, status,
      payment_reference, proof_image_id, admin_note, reject_reason, redeem_code,
      idempotency_key, sub2api_redeem_id, sub2api_result_json, sub2api_error,
      credit_attempt_count, created_at, updated_at, submitted_at, approved_at,
      crediting_at, credited_at, rejected_at, cancelled_at, expired_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'old-order',
    'old-plan',
    '1',
    'alice',
    'alice@example.com',
    88,
    'CNY',
    '旧固定 88 元',
    'awaiting_proof',
    null,
    null,
    null,
    null,
    'ticket_recharge_old_order',
    null,
    null,
    null,
    null,
    0,
    '2026-06-01T00:00:00.000Z',
    '2026-06-01T00:00:00.000Z',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  db.close()
}

test('static page routes split tickets and payments', async () => {
  const { store, handler } = buildHarness()
  const tickets = await invokeStatic(handler, { url: '/tickets' })
  const ticketsHtml = await invokeStatic(handler, { url: '/tickets.html' })
  const payments = await invokeStatic(handler, { url: '/payments' })
  const paymentsHtml = await invokeStatic(handler, { url: '/payments.html' })

  for (const response of [tickets, ticketsHtml]) {
    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['Content-Type'], 'text/html; charset=utf-8')
    assertTicketShell(response.body)
    assertTicketEntrypoint(response.body)
  }

  for (const response of [payments, paymentsHtml]) {
    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['Content-Type'], 'text/html; charset=utf-8')
    assertPaymentShell(response.body)
  }
  store.close()
})

test('static revenue routes resolve revenue shell separately from tickets and payments', async () => {
  const { store, handler } = buildHarness()
  const revenue = await invokeStatic(handler, { url: '/revenue' })
  const revenueHtml = await invokeStatic(handler, { url: '/revenue.html' })
  const tickets = await invokeStatic(handler, { url: '/tickets' })
  const payments = await invokeStatic(handler, { url: '/payments' })

  for (const response of [revenue, revenueHtml]) {
    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['Content-Type'], 'text/html; charset=utf-8')
    assertRevenueShell(response.body)
  }
  assert.equal(revenue.body, revenueHtml.body)
  assertTicketShell(tickets.body)
  assertPaymentShell(payments.body)
  assert.notEqual(revenue.body, tickets.body)
  assert.notEqual(revenue.body, payments.body)
  store.close()
})

test('base path static routes strip prefix on segment boundaries', async () => {
  const { store, handler } = buildHarnessWithBasePath('/ticket-system')
  const tickets = await invokeStatic(handler, { url: '/ticket-system/tickets' })
  const payments = await invokeStatic(handler, { url: '/ticket-system/payments' })
  const revenue = await invokeStatic(handler, { url: '/ticket-system/revenue' })
  const styles = await invokeStatic(handler, { url: '/ticket-system/styles.css' })
  const boundary = await invokeStatic(handler, { url: '/ticket-systemish/payments' })

  assert.equal(tickets.statusCode, 200)
  assert.equal(payments.statusCode, 200)
  assert.equal(revenue.statusCode, 200)
  assert.equal(styles.statusCode, 200)
  assert.equal(styles.headers['Content-Type'], 'text/css; charset=utf-8')
  assertTicketShell(tickets.body)
  assertPaymentShell(payments.body)
  assertRevenueShell(revenue.body)
  assert.match(styles.body, /--color-bg|body\s*\{/)
  assert.equal(boundary.statusCode, 200)
  assertTicketShell(boundary.body)
  assert.notEqual(boundary.body, payments.body)
  store.close()
})

test('page-scoped static asset routes serve real files for prefixed proxy paths', async () => {
  const root = buildHarness()
  const prefixed = buildHarnessWithBasePath('/ticket-system')

  const cases = [
    { rootUrl: '/tickets/styles.css', prefixedUrl: '/ticket-system/tickets/styles.css', contentType: 'text/css; charset=utf-8', bodyPattern: /--color-bg|body\s*\{/ },
    { rootUrl: '/tickets/tickets.js', prefixedUrl: '/ticket-system/tickets/tickets.js', contentType: 'text/javascript; charset=utf-8', bodyPattern: /from '\.\/shared\.js'|loadSession/ },
    { rootUrl: '/tickets/shared.js', prefixedUrl: '/ticket-system/tickets/shared.js', contentType: 'text/javascript; charset=utf-8', bodyPattern: /export function apiUrl/ },
    { rootUrl: '/payments/payments.js', prefixedUrl: '/ticket-system/payments/payments.js', contentType: 'text/javascript; charset=utf-8', bodyPattern: /renderUserPayment|refreshEverything/ },
    { rootUrl: '/revenue/revenue.js', prefixedUrl: '/ticket-system/revenue/revenue.js', contentType: 'text/javascript; charset=utf-8', bodyPattern: /refreshStats|revenuePipeline/ },
  ]

  for (const item of cases) {
    const rootAsset = await invokeStatic(root.handler, { url: item.rootUrl })
    const prefixedAsset = await invokeStatic(prefixed.handler, { url: item.prefixedUrl })

    assert.equal(rootAsset.statusCode, 200)
    assert.equal(rootAsset.headers['Content-Type'], item.contentType)
    assert.match(rootAsset.body, item.bodyPattern)
    assert.doesNotMatch(rootAsset.body, /<html/i)

    assert.equal(prefixedAsset.statusCode, 200)
    assert.equal(prefixedAsset.headers['Content-Type'], item.contentType)
    assert.equal(prefixedAsset.body, rootAsset.body)
    assert.doesNotMatch(prefixedAsset.body, /<html/i)
  }

  root.store.close()
  prefixed.store.close()
})

test('base path exact public prefix redirects to tickets and preserves query', async () => {
  const { store, handler } = buildHarnessWithBasePath('/ticket-system')
  const redirected = await invoke(handler, { url: '/ticket-system?token=user-token&theme=dark' })

  assert.equal(redirected.statusCode, 302)
  assert.equal(redirected.headers.Location, '/ticket-system/tickets?token=user-token&theme=dark')
  assert.equal(redirected.headers['X-Frame-Options'], 'ALLOWALL')
  assert.equal(redirected.headers['Content-Security-Policy'], 'frame-ancestors *')
  assert.equal(redirected.body, '')
  store.close()
})

test('base path api session preserves query while stripping prefix', async () => {
  const { store, handler } = buildHarnessWithBasePath('/ticket-system')
  const session = await invoke(handler, { url: '/ticket-system/api/session?token=bad-token' })

  assert.equal(session.statusCode, 401)
  assert.equal(session.headers['Content-Type'], 'application/json; charset=utf-8')
  assert.deepEqual(jsonResponse(session), { error: 'sub2api token 无效或已过期' })
  store.close()
})

test('base path keeps prefixed static aliases compatible with root fallback behavior', async () => {
  const root = buildHarness()
  const prefixed = buildHarnessWithBasePath('/ticket-system')

  const rootPayments = await invokeStatic(root.handler, { url: '/payments' })
  const prefixedPayments = await invokeStatic(prefixed.handler, { url: '/ticket-system/payments' })
  const prefixedTickets = await invokeStatic(prefixed.handler, { url: '/ticket-system/tickets' })
  const prefixedRevenue = await invokeStatic(prefixed.handler, { url: '/ticket-system/revenue' })
  const prefixedStyles = await invokeStatic(prefixed.handler, { url: '/ticket-system/styles.css' })
  const prefixedMissing = await invokeStatic(prefixed.handler, { url: '/ticket-system/missing-static-entry' })
  const prefixedTraversal = await invokeStatic(prefixed.handler, { url: '/ticket-system/../package.json' })
  const segmentBoundary = await invokeStatic(prefixed.handler, { url: '/ticket-systemish/payments' })

  assert.equal(rootPayments.statusCode, 200)
  assert.equal(prefixedPayments.statusCode, 200)
  assert.equal(prefixedTickets.statusCode, 200)
  assert.equal(prefixedRevenue.statusCode, 200)
  assert.equal(prefixedStyles.statusCode, 200)
  assert.equal(prefixedStyles.headers['Content-Type'], 'text/css; charset=utf-8')
  assertPaymentShell(rootPayments.body)
  assertPaymentShell(prefixedPayments.body)
  assert.equal(prefixedPayments.body, rootPayments.body)
  assertTicketShell(prefixedTickets.body)
  assertRevenueShell(prefixedRevenue.body)
  assert.match(prefixedStyles.body, /--color-bg|body\s*\{/) 
  assert.equal(prefixedMissing.statusCode, 200)
  assert.equal(prefixedTraversal.statusCode, 200)
  assertTicketShell(prefixedMissing.body)
  assertTicketShell(prefixedTraversal.body)
  assert.equal(prefixedTraversal.body.includes('sub2api-ticket-system'), false)
  assert.equal(segmentBoundary.statusCode, 200)
  assertTicketShell(segmentBoundary.body)
  assert.notEqual(segmentBoundary.body, prefixedPayments.body)

  root.store.close()
  prefixed.store.close()
})

test('base path dispatches prefixed session tickets recharge plan and revenue routes', async () => {
  const { store, handler } = buildHarnessWithFetch(buildFetch(), {
    publicBasePath: '/ticket-system',
    revenueStatsNow: '2026-06-20T00:00:00.000Z',
  })
  seedRevenueStatsRows(store)

  const session = await invoke(handler, { url: '/ticket-system/api/session?token=bad-token' })
  assert.equal(session.statusCode, 401)
  assert.deepEqual(jsonResponse(session), { error: 'sub2api token 无效或已过期' })

  const createdTicket = await invoke(handler, {
    method: 'POST',
    url: '/ticket-system/api/tickets?token=user-token',
    body: JSON.stringify({ title: '前缀工单', category: 'api', priority: 'normal', content: '前缀创建成功' }),
  })
  assert.equal(createdTicket.statusCode, 201)
  const ticketId = jsonResponse(createdTicket).ticket.id

  const ticketList = await invoke(handler, { url: '/ticket-system/api/tickets?token=user-token' })
  assert.equal(ticketList.statusCode, 200)
  assert.deepEqual(jsonResponse(ticketList).tickets.map((ticket) => ticket.id), [ticketId])

  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/ticket-system/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '前缀固定 50 元',
      amount: 50,
      currency: 'CNY',
      instructions: '扫码付款后上传凭证',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(createdPlan.statusCode, 201)
  const planId = jsonResponse(createdPlan).plan.id

  const publicPlans = await invoke(handler, { url: '/ticket-system/api/recharge/plans?token=user-token' })
  assert.equal(publicPlans.statusCode, 200)
  assert.equal(jsonResponse(publicPlans).plans.some((plan) => plan.id === planId), true)

  const revenue = await invoke(handler, {
    url: '/ticket-system/api/admin/revenue/stats?token=admin-token&preset=today',
  })
  assert.equal(revenue.statusCode, 200)
  assert.equal(jsonResponse(revenue).range.from, '2026-06-20T00:00:00.000Z')
  assert.equal(jsonResponse(revenue).range.to, '2026-06-21T00:00:00.000Z')

  const revenueForbidden = await invoke(handler, {
    url: '/ticket-system/api/admin/revenue/stats?token=user-token',
  })
  assert.equal(revenueForbidden.statusCode, 403)
  assert.deepEqual(jsonResponse(revenueForbidden), { error: '只有管理员可以查看收入统计' })

  store.close()
})

test('base path normalization accepts leading slash and trailing slash variants', async () => {
  const normalized = buildHarnessWithBasePath('/ticket-system/')
  const relative = buildHarnessWithBasePath('ticket-system')
  const normalizedPayments = await invokeStatic(normalized.handler, { url: '/ticket-system/payments' })
  const relativeRevenue = await invokeStatic(relative.handler, { url: '/ticket-system/revenue' })

  assert.equal(normalizedPayments.statusCode, 200)
  assertPaymentShell(normalizedPayments.body)
  assert.equal(relativeRevenue.statusCode, 200)
  assertRevenueShell(relativeRevenue.body)
  normalized.store.close()
  relative.store.close()
})

test('base path rejects malformed values', () => {
  for (const publicBasePath of ['/ticket-system?x', '/ticket-system#x', '/ticket-system//x']) {
    assert.throws(
      () => buildHarnessWithBasePath(publicBasePath),
      /PUBLIC_BASE_PATH/,
    )
  }
})

test('base path empty option preserves root-mode static routes and session api', async () => {
  const { store, handler } = buildHarnessWithBasePath('')
  const payments = await invokeStatic(handler, { url: '/payments' })
  const session = await invoke(handler, { url: '/api/session?token=bad-token' })
  const root = await invokeStatic(handler, { url: '/' })

  assert.equal(payments.statusCode, 200)
  assertPaymentShell(payments.body)
  assert.equal(session.statusCode, 401)
  assert.deepEqual(jsonResponse(session), { error: 'sub2api token 无效或已过期' })
  assert.equal(root.statusCode, 200)
  assertTicketShell(root.body)
  store.close()
})

test('static root aliases ticket page without recharge shell', async () => {
  const { store, handler } = buildHarness()
  const root = await invokeStatic(handler, { url: '/' })
  const missing = await invokeStatic(handler, { url: '/missing-static-entry' })
  const traversal = await invokeStatic(handler, { url: '/../package.json' })

  assert.equal(root.statusCode, 200)
  assert.equal(missing.statusCode, 200)
  assert.equal(traversal.statusCode, 200)
  assertTicketShell(root.body)
  assertTicketShell(missing.body)
  assertTicketShell(traversal.body)
  assert.equal(traversal.body.includes('sub2api-ticket-system'), false)
  assert.equal(root.body, missing.body)
  store.close()
})

async function createRechargeOrderWithProof(handler, {
  token = 'user-token',
  title = '固定 50 元',
  amount = 50,
  paymentReference = 'pay-qa-001',
} = {}) {
  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title,
      amount,
      currency: 'CNY',
      instructions: '扫码付款后上传截图',
      enabled: true,
      sort_order: amount,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(createdPlan.statusCode, 201)
  const plan = jsonResponse(createdPlan).plan

  const createdOrder = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders?token=${token}`,
    body: JSON.stringify({ plan_id: plan.id }),
  })
  assert.equal(createdOrder.statusCode, 201)
  const order = jsonResponse(createdOrder).order

  const submitted = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${order.id}/proof?token=${token}`,
    body: JSON.stringify({
      payment_reference: paymentReference,
      proof_image: imagePayload({ name: 'proof.png' }),
    }),
  })
  assert.equal(submitted.statusCode, 200)
  return { plan, order: jsonResponse(submitted).order }
}

test('Sub2API admin client sends create-and-redeem with idempotency', async () => {
  const { createSub2apiAdminClient } = await import('../src/sub2apiAdminClient.js')
  const requests = []
  const client = createSub2apiAdminClient({
    baseURL: 'https://sub2api.example.com/',
    adminApiKey: 'test-admin-key',
    fetchImpl: async (url, options) => {
      requests.push({
        url,
        method: options.method,
        headers: options.headers,
        body: JSON.parse(options.body),
      })
      return new Response(JSON.stringify({
        code: 0,
        data: { redeem_code: { code: 'ticket_recharge_order_123' } },
      }), { status: 200 })
    },
  })

  const result = await client.createAndRedeemBalance({
    orderId: 'order_123',
    userId: '42',
    amount: '88.5',
    notes: '工单充值 order_123',
    attempt: 2,
  })

  assert.deepEqual(result, { redeem_code: { code: 'ticket_recharge_order_123' } })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://sub2api.example.com/api/v1/admin/redeem-codes/create-and-redeem')
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].headers['x-api-key'], 'test-admin-key')
  assert.equal(requests[0].headers['Idempotency-Key'], 'ticket_recharge_order_123_attempt_2')
  assert.equal(requests[0].headers['Content-Type'], 'application/json')
  assert.deepEqual(requests[0].body, {
    code: 'ticket_recharge_order_123',
    type: 'balance',
    value: 88.5,
    user_id: 42,
    notes: '工单充值 order_123',
  })
})

test('Sub2API admin client rejects HTTP 200 without redeem result', async () => {
  const { createSub2apiAdminClient } = await import('../src/sub2apiAdminClient.js')

  for (const body of ['', 'null', '{}', JSON.stringify({ code: 0 })]) {
    const client = createSub2apiAdminClient({
      baseURL: 'https://sub2api.example.com/',
      adminApiKey: 'test-admin-key',
      fetchImpl: async () => new Response(body, { status: 200 }),
    })

    await assert.rejects(
      client.createAndRedeemBalance({
        orderId: 'order_empty_success',
        userId: '42',
        amount: '88.5',
        notes: '空响应检查',
        attempt: 1,
      }),
      (error) => {
        assert.equal(error.status, 502)
        assert.match(error.message, /Sub2API 管理接口未返回有效兑换码结果/)
        return true
      },
    )
  }
})

test('recharge config rejects missing admin api key and malformed input without leaking secrets', async () => {
  const { createSub2apiAdminClient } = await import('../src/sub2apiAdminClient.js')
  const configuredKey = 'admin-deadbeefcafebabe'
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response('{}', { status: 200 })
  }

  const missingKeyClient = createSub2apiAdminClient({
    baseURL: 'https://sub2api.example.com',
    adminApiKey: '',
    fetchImpl,
  })
  await assert.rejects(
    missingKeyClient.createAndRedeemBalance({
      orderId: 'missing_key',
      userId: '42',
      amount: 10,
      notes: '缺少密钥',
      attempt: 1,
    }),
    (error) => {
      assert.match(error.message, /管理员 API Key 未配置/)
      assertNoAdminSecretLeak(error.message, configuredKey)
      return true
    },
  )

  const unsafeUserClient = createSub2apiAdminClient({
    baseURL: 'https://sub2api.example.com',
    adminApiKey: configuredKey,
    fetchImpl,
  })
  await assert.rejects(
    unsafeUserClient.createAndRedeemBalance({
      orderId: 'bad_user',
      userId: '9007199254740993',
      amount: 10,
      notes: '用户 ID 无效',
      attempt: 1,
    }),
    (error) => {
      assert.match(error.message, /用户 ID 必须是正整数/)
      assertNoAdminSecretLeak(error.message, configuredKey)
      return true
    },
  )

  await assert.rejects(
    unsafeUserClient.createAndRedeemBalance({
      orderId: 'bad_amount',
      userId: '42',
      amount: 'not-a-number',
      notes: '金额无效',
      attempt: 1,
    }),
    /充值金额必须是正数/,
  )
  assert.equal(calls, 0)
})

test('recharge config parses backend-only env defaults without exposing plan data', async () => {
  const { parseRechargeConfig } = await import('../src/sub2apiAdminClient.js')

  const defaults = parseRechargeConfig({})
  assert.equal(defaults.enabled, false)
  assert.equal(defaults.proofImageMaxBytes, 10 * 1024 * 1024)
  assert.equal(defaults.qrImageMaxBytes, 2 * 1024 * 1024)
  assert.equal(defaults.creditEndpoint, '/api/v1/admin/redeem-codes/create-and-redeem')
  assert.equal(Object.hasOwn(defaults, 'plans'), false)

  const configured = parseRechargeConfig({
    SUB2API_ADMIN_API_KEY: 'not-real-key',
    MANUAL_RECHARGE_ENABLED: 'true',
    MANUAL_RECHARGE_PROOF_IMAGE_MAX_BYTES: '12345',
    MANUAL_RECHARGE_QR_IMAGE_MAX_BYTES: '23456',
    MANUAL_RECHARGE_CREDIT_ENDPOINT: '/custom-credit',
  })
  assert.deepEqual(configured, {
    enabled: true,
    proofImageMaxBytes: 12345,
    qrImageMaxBytes: 23456,
    creditEndpoint: '/custom-credit',
    adminApiKey: 'not-real-key',
  })
})

test('numeric sub2api user id accepts positive safe integer strings only', async () => {
  const { toPositiveSafeInteger } = await import('../src/sub2apiAdminClient.js')

  assert.equal(toPositiveSafeInteger('42', '用户 ID'), 42)
  assert.equal(toPositiveSafeInteger(42, '用户 ID'), 42)
  assert.throws(() => toPositiveSafeInteger('42.5', '用户 ID'), /用户 ID 必须是正整数/)
  assert.throws(() => toPositiveSafeInteger('0', '用户 ID'), /用户 ID 必须是正整数/)
  assert.throws(() => toPositiveSafeInteger('9007199254740993', '用户 ID'), /用户 ID 必须是正整数/)
})

test('session and recharge errors do not expose admin api key', async () => {
  const { createSub2apiAdminClient } = await import('../src/sub2apiAdminClient.js')
  const configuredKey = 'admin-deadbeefcafebabe'
  const fetchImpl = async () => {
    return new Response(JSON.stringify({
      code: 0,
      data: {
        id: 9,
        username: 'root',
        role: 'admin',
        status: 'active',
        SUB2API_ADMIN_API_KEY: configuredKey,
        admin_api_key: configuredKey,
        nested: { 'x-api-key': configuredKey },
      },
    }), { status: 200 })
  }
  const { store, handler } = buildHarnessWithFetch(fetchImpl)

  const session = await invoke(handler, { url: '/api/session?token=admin-token' })
  assert.equal(session.statusCode, 200)
  assertNoAdminSecretLeak(jsonResponse(session), configuredKey)

  store.close()

  const failingAuth = buildHarnessWithFetch(async () => {
    throw new Error(`SUB2API_ADMIN_API_KEY ${configuredKey} x-api-key`)
  })
  const authFailure = await invoke(failingAuth.handler, { url: '/api/session?token=admin-token' })
  assert.equal(authFailure.statusCode, 500)
  assertNoAdminSecretLeak(jsonResponse(authFailure), configuredKey)
  failingAuth.store.close()

  const client = createSub2apiAdminClient({
    baseURL: 'https://sub2api.example.com',
    adminApiKey: configuredKey,
    fetchImpl: async () => {
      return new Response(JSON.stringify({
        code: 500,
        message: `downstream leaked SUB2API_ADMIN_API_KEY ${configuredKey} x-api-key`,
      }), { status: 500 })
    },
  })

  await assert.rejects(
    client.createAndRedeemBalance({
      orderId: 'leak_check',
      userId: '42',
      amount: 10,
      notes: '泄露检查',
      attempt: 1,
    }),
    (error) => {
      assertNoAdminSecretLeak(error.message, configuredKey)
      return true
    },
  )
})

test('admin revenue stats uses revenue payment amount basis while separating currencies counts pipeline and omitting private fields', async () => {
  const { store, handler } = buildHarnessWithFetch(buildFetch(), {
    rechargeConfig: { adminApiKey: 'admin-deadbeefcafebabe' },
    revenueStatsNow: '2026-06-20T00:00:00.000Z',
  })
  const { planCny, planUsd } = seedRevenueStatsRows(store)

  const response = await invoke(handler, {
    url: '/api/admin/revenue/stats?token=admin-token&preset=30d&from=2026-06-10T00:00:00.000Z&to=2026-06-12T00:00:00.000Z',
  })
  assert.equal(response.statusCode, 200)
  const stats = jsonResponse(response)

  assert.deepEqual(stats.range, {
    from: '2026-06-10T00:00:00.000Z',
    to: '2026-06-12T00:00:00.000Z',
    preset: '30d',
    currency: null,
  })
  assert.equal(stats.generated_at, '2026-06-20T00:00:00.000Z')
  assert.deepEqual(stats.currencies, [
    { currency: 'CNY', payment_amount: 1, payment_count: 1, average_payment_amount: 1, credited_amount: 1, credited_count: 1, average_credited_amount: 1 },
    { currency: 'USD', payment_amount: 8.25, payment_count: 1, average_payment_amount: 8.25, credited_amount: 8.25, credited_count: 1, average_credited_amount: 8.25 },
  ])
  assert.deepEqual(stats.daily_series, [
    { date: '2026-06-10', currency: 'CNY', payment_amount: 1, payment_count: 1, credited_amount: 1, credited_count: 1 },
    { date: '2026-06-11', currency: 'USD', payment_amount: 8.25, payment_count: 1, credited_amount: 8.25, credited_count: 1 },
  ])
  assert.deepEqual(stats.top_plans, [
    { plan_id: planUsd.id, plan_title: 'USD 套餐', currency: 'USD', payment_amount: 8.25, payment_count: 1, credited_amount: 8.25, credited_count: 1 },
    { plan_id: planCny.id, plan_title: 'CNY 套餐', currency: 'CNY', payment_amount: 1, payment_count: 1, credited_amount: 1, credited_count: 1 },
  ])
  assert.deepEqual(stats.top_users, [
    { masked_user_id: 'user_e4431691', currency: 'USD', payment_amount: 8.25, payment_count: 1, credited_amount: 8.25, credited_count: 1 },
    { masked_user_id: 'user_e4431691', currency: 'CNY', payment_amount: 1, payment_count: 1, credited_amount: 1, credited_count: 1 },
  ])
  assert.deepEqual(Object.fromEntries(stats.pipeline_snapshot.map((entry) => [entry.status, entry.count])), {
    awaiting_proof: 1,
    submitted: 1,
    approved: 1,
    crediting: 1,
    credited: 2,
    credit_failed: 1,
    rejected: 1,
    cancelled: 1,
    expired: 1,
  })
  assert.deepEqual(stats.pipeline_snapshot.find((entry) => entry.status === 'credited').amounts, [
    { currency: 'CNY', payment_amount: 1, amount: 1 },
    { currency: 'USD', payment_amount: 8.25, amount: 8.25 },
  ])
  assert.equal(JSON.stringify(stats.currencies).includes('10'), false)

  const cnyOnly = await invoke(handler, {
    url: '/api/admin/revenue/stats?token=admin-token&from=2026-06-10T00:00:00.000Z&to=2026-06-12T00:00:00.000Z&currency=cny',
  })
  assert.equal(cnyOnly.statusCode, 200)
  assert.deepEqual(jsonResponse(cnyOnly).currencies.map((item) => item.currency), ['CNY'])
  assert.deepEqual(jsonResponse(cnyOnly).currencies.map((item) => item.payment_amount), [1])
  assert.deepEqual(jsonResponse(cnyOnly).pipeline_snapshot.find((entry) => entry.status === 'cancelled').amounts, [])

  assertNoKeysDeep(stats, [
    'user_name',
    'user_email',
    'payment_reference',
    'redeem_code',
    'proof_image',
    'idempotency_key',
    'sub2api_redeem_id',
    'sub2api_result',
    'sub2api_error',
    'admin_api_key',
    'SUB2API_ADMIN_API_KEY',
    'x-api-key',
  ])
  const serialized = JSON.stringify(stats)
  for (const forbidden of [
    'privacy user',
    'privacy@example.com',
    'pay-secret-reference',
    'proof-secret-image',
    'redeem-secret-code',
    'sub2api_',
    'idem-secret-key',
    'admin-deadbeefcafebabe',
    'SUB2API_ADMIN_API_KEY',
    'x-api-key',
    '999',
  ]) {
    assert.equal(serialized.includes(forbidden), false)
  }
  store.close()
})

test('admin revenue stats authorizes admins and rejects malformed query input', async () => {
  const { store, handler } = buildHarnessWithFetch(buildFetch(), {
    revenueStatsNow: '2026-06-20T00:00:00.000Z',
  })
  seedRevenueStatsRows(store)

  const admin = await invoke(handler, { url: '/api/admin/revenue/stats?token=admin-token&preset=today' })
  assert.equal(admin.statusCode, 200)
  assert.equal(jsonResponse(admin).range.from, '2026-06-20T00:00:00.000Z')
  assert.equal(jsonResponse(admin).range.to, '2026-06-21T00:00:00.000Z')

  const forbidden = await invoke(handler, { url: '/api/admin/revenue/stats?token=user-token' })
  assert.equal(forbidden.statusCode, 403)
  assert.deepEqual(jsonResponse(forbidden), { error: '只有管理员可以查看收入统计' })
  assert.equal(Object.hasOwn(jsonResponse(forbidden), 'currencies'), false)
  assert.equal(Object.hasOwn(jsonResponse(forbidden), 'pipeline_snapshot'), false)

  for (const [url, message] of [
    ['/api/admin/revenue/stats?token=admin-token&preset=90d', '收入统计快捷范围不支持'],
    ['/api/admin/revenue/stats?token=admin-token&from=2026-99-99', '收入统计日期格式无效'],
    ['/api/admin/revenue/stats?token=admin-token&from=2026-06-12T00:00:00.000Z&to=2026-06-10T00:00:00.000Z', '收入统计开始时间必须早于结束时间'],
    ['/api/admin/revenue/stats?token=admin-token&currency=usd$', '收入统计币种格式无效'],
  ]) {
    const malformed = await invoke(handler, { url })
    assert.equal(malformed.statusCode, 400)
    assert.deepEqual(jsonResponse(malformed), { error: message })
  }
  store.close()
})

function parseSseEvents(res) {
  return res.chunks.join('').split('\n\n').flatMap((block) => {
    const lines = block.split('\n')
    const eventLine = lines.find((line) => line.startsWith('event: '))
    const dataLine = lines.find((line) => line.startsWith('data: '))
    if (!eventLine || !dataLine) return []
    return [{ event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) }]
  })
}

function waitForSseEvent(res, predicate) {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      cleanup()
      reject(new Error('timed out waiting for SSE event'))
    }, 1000)
    const check = () => {
      const event = parseSseEvents(res).find(predicate)
      if (!event) return
      cleanup()
      resolve(event)
    }
    const cleanup = () => {
      clearTimeout(deadline)
      res.off('write', check)
    }
    res.on('write', check)
    check()
  })
}

test('requires a valid sub2api token', async () => {
  const { store, handler } = buildHarness()
  const missing = await invoke(handler, { url: '/api/session' })
  assert.equal(missing.statusCode, 401)
  assert.match(jsonResponse(missing).error, /token/)

  const invalid = await invoke(handler, { url: '/api/session?token=bad-token' })
  assert.equal(invalid.statusCode, 401)
  store.close()
})

test('users can create and only see their own tickets', async () => {
  const { store, handler } = buildHarness()
  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: '无法使用', category: 'api', priority: 'high', content: '接口无法访问' }),
  })
  assert.equal(created.statusCode, 201)
  const ticketId = jsonResponse(created).ticket.id

  const ownList = await invoke(handler, { url: '/api/tickets?token=user-token' })
  assert.equal(jsonResponse(ownList).tickets.length, 1)
  assert.equal(jsonResponse(ownList).tickets[0].id, ticketId)

  const otherList = await invoke(handler, { url: '/api/tickets?token=other-token' })
  assert.equal(jsonResponse(otherList).tickets.length, 0)
  store.close()
})

test('admin can filter, reply, and change ticket status', async () => {
  const { store, handler } = buildHarness()
  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: '余额问题', category: 'billing', priority: 'normal', content: '充值未到账' }),
  })
  const ticketId = jsonResponse(created).ticket.id

  const adminList = await invoke(handler, { url: '/api/tickets?token=admin-token&status=open&q=余额' })
  assert.equal(jsonResponse(adminList).total, 1)

  const userStatusChange = await invoke(handler, {
    method: 'PATCH',
    url: `/api/tickets/${ticketId}/status?token=user-token`,
    body: JSON.stringify({ status: 'closed' }),
  })
  assert.equal(userStatusChange.statusCode, 403)

  const reply = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=admin-token`,
    body: JSON.stringify({ body: '已帮你核查，请稍后重试。' }),
  })
  assert.equal(reply.statusCode, 200)
  assert.equal(jsonResponse(reply).ticket.status, 'answered')

  const closed = await invoke(handler, {
    method: 'PATCH',
    url: `/api/tickets/${ticketId}/status?token=admin-token`,
    body: JSON.stringify({ status: 'closed' }),
  })
  assert.equal(closed.statusCode, 200)
  assert.equal(jsonResponse(closed).ticket.status, 'closed')
  assert.ok(jsonResponse(closed).ticket.events.some((event) => event.event_type === 'status_changed'))
  store.close()
})

test('admin recharge plan api creates fixed qr plan', async () => {
  const { store, handler } = buildHarness()

  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 50 元',
      amount: 50,
      currency: 'CNY',
      instructions: '扫码付款后上传凭证',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })

  assert.equal(created.statusCode, 201)
  const plan = jsonResponse(created).plan
  assert.equal(plan.amount, 50)
  assert.equal(plan.currency, 'CNY')
  assert.equal(plan.enabled, true)
  assert.match(plan.qr_image.url, /^\/api\/admin\/recharge\/plans\/[^/]+\/qr$/)
  assert.equal(Object.hasOwn(plan.qr_image, 'content'), false)
  assert.equal(JSON.stringify(plan).includes(validPngBase64), false)

  const qr = await invoke(handler, { url: `${plan.qr_image.url}?token=admin-token` })
  assert.equal(qr.statusCode, 200)
  assert.equal(qr.headers['Content-Type'], 'image/png')
  assert.equal(Buffer.compare(Buffer.from(qr.body), Buffer.from(validPngBase64, 'base64')), 0)
  store.close()
})

test('ticket store migrates old recharge amounts into split payment and credit fields', () => {
  const dbPath = tempPath('old-recharge.sqlite')
  seedOldRechargeSchema(dbPath)

  const store = new TicketStore(dbPath)
  const planColumns = store.db.prepare('PRAGMA table_info(recharge_plans)').all().map((column) => column.name)
  const orderColumns = store.db.prepare('PRAGMA table_info(recharge_orders)').all().map((column) => column.name)
  for (const column of ['payment_amount', 'payment_currency', 'credit_amount', 'credit_currency']) {
    assert.equal(planColumns.includes(column), true)
    assert.equal(orderColumns.includes(column), true)
  }

  const planRow = store.db.prepare('SELECT * FROM recharge_plans WHERE id = ?').get('old-plan')
  assert.equal(planRow.payment_amount, 88)
  assert.equal(planRow.payment_currency, 'CNY')
  assert.equal(planRow.credit_amount, 88)
  assert.equal(planRow.credit_currency, 'CNY')
  const orderRow = store.db.prepare('SELECT * FROM recharge_orders WHERE id = ?').get('old-order')
  assert.equal(orderRow.payment_amount, 88)
  assert.equal(orderRow.payment_currency, 'CNY')
  assert.equal(orderRow.credit_amount, 88)
  assert.equal(orderRow.credit_currency, 'CNY')

  const { plans } = store.listRechargePlans({ actor: { role: 'admin', id: '9' }, includeDisabled: true })
  assert.equal(plans[0].payment_amount, 88)
  assert.equal(plans[0].payment_currency, 'CNY')
  assert.equal(plans[0].credit_amount, 88)
  assert.equal(plans[0].credit_currency, 'CNY')
  assert.equal(plans[0].amount, 88)
  assert.equal(plans[0].currency, 'CNY')

  const order = store.getRechargeOrder({ role: 'admin', id: '9' }, 'old-order').order
  assert.equal(order.payment_amount, 88)
  assert.equal(order.payment_currency, 'CNY')
  assert.equal(order.credit_amount, 88)
  assert.equal(order.credit_currency, 'CNY')
  assert.equal(order.amount, 88)
  assert.equal(order.currency, 'CNY')
  store.close()
})

test('admin recharge plan api can list patch disable and enable plan', async () => {
  const { store, handler } = buildHarness()
  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 50 元',
      amount: 50,
      currency: 'CNY',
      qr_image: imagePayload(),
      enabled: true,
      sort_order: 20,
    }),
  })
  const id = jsonResponse(created).plan.id

  const patched = await invoke(handler, {
    method: 'PATCH',
    url: `/api/admin/recharge/plans/${id}?token=admin-token`,
    body: JSON.stringify({ title: '固定 100 元', amount: 100, sort_order: 5 }),
  })
  assert.equal(patched.statusCode, 200)
  assert.equal(jsonResponse(patched).plan.amount, 100)
  assert.equal(jsonResponse(patched).plan.currency, 'CNY')
  assert.equal(jsonResponse(patched).plan.payment_amount, 100)
  assert.equal(jsonResponse(patched).plan.payment_currency, 'CNY')
  assert.equal(jsonResponse(patched).plan.credit_amount, 100)
  assert.equal(jsonResponse(patched).plan.credit_currency, 'CNY')
  assert.equal(jsonResponse(patched).plan.title, '固定 100 元')
  assert.equal(jsonResponse(patched).plan.sort_order, 5)

  const patchedCurrency = await invoke(handler, {
    method: 'PATCH',
    url: `/api/admin/recharge/plans/${id}?token=admin-token`,
    body: JSON.stringify({ currency: 'USD' }),
  })
  assert.equal(patchedCurrency.statusCode, 200)
  assert.equal(jsonResponse(patchedCurrency).plan.amount, 100)
  assert.equal(jsonResponse(patchedCurrency).plan.currency, 'USD')
  assert.equal(jsonResponse(patchedCurrency).plan.payment_amount, 100)
  assert.equal(jsonResponse(patchedCurrency).plan.payment_currency, 'USD')
  assert.equal(jsonResponse(patchedCurrency).plan.credit_amount, 100)
  assert.equal(jsonResponse(patchedCurrency).plan.credit_currency, 'USD')

  const disabled = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/plans/${id}/disable?token=admin-token`,
  })
  assert.equal(disabled.statusCode, 200)
  assert.equal(jsonResponse(disabled).plan.enabled, false)

  const listWithDisabled = await invoke(handler, { url: '/api/admin/recharge/plans?token=admin-token&include_disabled=1' })
  assert.equal(listWithDisabled.statusCode, 200)
  assert.equal(jsonResponse(listWithDisabled).plans.some((plan) => plan.id === id && plan.enabled === false), true)

  const listEnabledOnly = await invoke(handler, { url: '/api/admin/recharge/plans?token=admin-token' })
  assert.equal(listEnabledOnly.statusCode, 200)
  assert.equal(jsonResponse(listEnabledOnly).plans.some((plan) => plan.id === id), false)

  const enabled = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/plans/${id}/enable?token=admin-token`,
  })
  assert.equal(enabled.statusCode, 200)
  assert.equal(jsonResponse(enabled).plan.enabled, true)
  store.close()
})

test('admin recharge plan api rejects malformed enabled values', async (t) => {
  const { store, handler } = buildHarness()
  t.after(() => store.close())

  const malformedValues = ['false', 'true', 1, 0, null]
  for (const enabled of malformedValues) {
    const created = await invoke(handler, {
      method: 'POST',
      url: '/api/admin/recharge/plans?token=admin-token',
      body: JSON.stringify({
        title: `固定金额 ${String(enabled)}`,
        amount: 50,
        currency: 'CNY',
        enabled,
        sort_order: 10,
        qr_image: imagePayload(),
      }),
    })
    assert.equal(created.statusCode, 400)
    assert.equal(jsonResponse(created).error, '请选择充值方案是否启用')
  }

  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 50 元',
      amount: 50,
      currency: 'CNY',
      enabled: true,
      sort_order: 20,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(created.statusCode, 201)
  const id = jsonResponse(created).plan.id

  for (const enabled of malformedValues) {
    const patched = await invoke(handler, {
      method: 'PATCH',
      url: `/api/admin/recharge/plans/${id}?token=admin-token`,
      body: JSON.stringify({ enabled }),
    })
    assert.equal(patched.statusCode, 400)
    assert.equal(jsonResponse(patched).error, '请选择充值方案是否启用')
  }
})

test('admin recharge plan api forbids non admins and hides disabled qr from users', async () => {
  const { store, handler } = buildHarness()
  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 50 元',
      amount: 50,
      currency: 'CNY',
      qr_image: imagePayload(),
      enabled: true,
      sort_order: 30,
    }),
  })
  const id = jsonResponse(created).plan.id
  await invoke(handler, { method: 'POST', url: `/api/admin/recharge/plans/${id}/disable?token=admin-token` })

  const list = await invoke(handler, { url: '/api/admin/recharge/plans?token=user-token' })
  assert.equal(list.statusCode, 403)

  const create = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=user-token',
    body: JSON.stringify({
      title: '固定 20 元',
      amount: 20,
      currency: 'CNY',
      qr_image: imagePayload(),
    }),
  })
  assert.equal(create.statusCode, 403)

  const edit = await invoke(handler, {
    method: 'PATCH',
    url: `/api/admin/recharge/plans/${id}?token=user-token`,
    body: JSON.stringify({ title: '恶意修改' }),
  })
  assert.equal(edit.statusCode, 403)

  const disable = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/plans/${id}/disable?token=user-token`,
  })
  assert.equal(disable.statusCode, 403)

  const enable = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/plans/${id}/enable?token=user-token`,
  })
  assert.equal(enable.statusCode, 403)

  const qr = await invoke(handler, { url: `/api/admin/recharge/plans/${id}/qr?token=user-token` })
  assert.equal(qr.statusCode, 403)
  store.close()
})

test('admin recharge plan api rejects invalid qr image input with chinese errors', async () => {
  const { store, handler } = buildHarness()

  const badAmount = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定金额',
      amount: Number.NaN,
      currency: 'CNY',
      qr_image: imagePayload(),
    }),
  })
  assert.equal(badAmount.statusCode, 400)
  assert.equal(jsonResponse(badAmount).error, '充值金额必须大于 0')

  const missingCurrency = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定金额',
      amount: 50,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(missingCurrency.statusCode, 400)
  assert.equal(jsonResponse(missingCurrency).error, '请填写充值币种')

  const missingEnabled = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定金额',
      amount: 50,
      currency: 'CNY',
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(missingEnabled.statusCode, 400)
  assert.equal(jsonResponse(missingEnabled).error, '请选择充值方案是否启用')

  const missingSortOrder = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定金额',
      amount: 50,
      currency: 'CNY',
      enabled: true,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(missingSortOrder.statusCode, 400)
  assert.equal(jsonResponse(missingSortOrder).error, '请填写充值方案排序')

  const invalidSortOrder = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定金额',
      amount: 50,
      currency: 'CNY',
      enabled: true,
      sort_order: '靠前',
      qr_image: imagePayload(),
    }),
  })
  assert.equal(invalidSortOrder.statusCode, 400)
  assert.equal(jsonResponse(invalidSortOrder).error, '充值方案排序必须是整数')

  const unsupportedMime = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定金额',
      amount: 50,
      currency: 'CNY',
      enabled: true,
      sort_order: 20,
      qr_image: imagePayload({ type: 'image/svg+xml' }),
    }),
  })
  assert.equal(unsupportedMime.statusCode, 400)
  assert.equal(jsonResponse(unsupportedMime).error, '二维码图片类型不支持')

  const malformedBase64 = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定金额',
      amount: 50,
      currency: 'CNY',
      enabled: true,
      sort_order: 30,
      qr_image: imagePayload({ data: 'not base64!' }),
    }),
  })
  assert.equal(malformedBase64.statusCode, 400)
  assert.equal(jsonResponse(malformedBase64).error, '二维码图片 base64 格式无效')

  const magicMismatch = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定金额',
      amount: 50,
      currency: 'CNY',
      enabled: true,
      sort_order: 40,
      qr_image: imagePayload({ type: 'image/jpeg' }),
    }),
  })
  assert.equal(magicMismatch.statusCode, 400)
  assert.equal(jsonResponse(magicMismatch).error, '二维码图片 MIME 类型不匹配')
  store.close()
})

test('user recharge api creates order from fixed plan and submits proof', async () => {
  const { store, handler } = buildHarness()
  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 50 元',
      amount: 50,
      currency: 'CNY',
      instructions: '扫码付款后上传截图',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(createdPlan.statusCode, 201)
  const planId = jsonResponse(createdPlan).plan.id

  const plans = await invoke(handler, { url: '/api/recharge/plans?token=user-token' })
  assert.equal(plans.statusCode, 200)
  assert.deepEqual(jsonResponse(plans).plans.map((plan) => ({
    id: plan.id,
    title: plan.title,
    payment_amount: plan.payment_amount,
    payment_currency: plan.payment_currency,
    credit_amount: plan.credit_amount,
    credit_currency: plan.credit_currency,
    amount: plan.amount,
    currency: plan.currency,
    instructions: plan.instructions,
    qr_url: plan.qr_url,
  })), [{
    id: planId,
    title: '固定 50 元',
    payment_amount: 50,
    payment_currency: 'CNY',
    credit_amount: 50,
    credit_currency: 'CNY',
    amount: 50,
    currency: 'CNY',
    instructions: '扫码付款后上传截图',
    qr_url: `/api/recharge/plans/${planId}/qr`,
  }])
  assert.equal(Object.hasOwn(jsonResponse(plans).plans[0], 'qr_image'), false)
  assert.equal(Object.hasOwn(jsonResponse(plans).plans[0], 'created_by_id'), false)
  assert.equal(JSON.stringify(jsonResponse(plans)).includes(validPngBase64), false)

  const qr = await invoke(handler, { url: `/api/recharge/plans/${planId}/qr?token=user-token` })
  assert.equal(qr.statusCode, 200)
  assert.equal(qr.headers['Content-Type'], 'image/png')
  assert.equal(Buffer.compare(Buffer.from(qr.body), Buffer.from(validPngBase64, 'base64')), 0)

  const createdOrder = await invoke(handler, {
    method: 'POST',
    url: '/api/recharge/orders?token=user-token',
    body: JSON.stringify({ plan_id: planId }),
  })
  assert.equal(createdOrder.statusCode, 201)
  const order = jsonResponse(createdOrder).order
  assert.equal(order.status, 'awaiting_proof')
  assert.equal(order.amount, 50)
  assert.equal(order.currency, 'CNY')
  assert.equal(order.user_id, '1')
  assert.equal(jsonResponse(createdOrder).qr_url, `/api/recharge/plans/${planId}/qr`)
  assert.equal(JSON.stringify(jsonResponse(createdOrder)).includes(validPngBase64), false)

  const submitted = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${order.id}/proof?token=user-token`,
    body: JSON.stringify({
      proof_image: imagePayload({ name: 'proof.png' }),
    }),
  })
  assert.equal(submitted.statusCode, 200)
  const submittedOrder = jsonResponse(submitted).order
  assert.equal(submittedOrder.status, 'submitted')
  assert.equal(submittedOrder.payment_reference, `AUTO-${order.id}`)
  assert.match(submittedOrder.proof_image.url, new RegExp(`^/api/recharge/orders/${order.id}/proof$`))
  assert.equal(JSON.stringify(submittedOrder).includes(validPngBase64), false)

  const proof = await invoke(handler, { url: `/api/recharge/orders/${order.id}/proof?token=user-token` })
  assert.equal(proof.statusCode, 200)
  assert.equal(proof.headers['Content-Type'], 'image/png')

  const list = await invoke(handler, { url: '/api/recharge/orders?token=user-token' })
  assert.equal(list.statusCode, 200)
  assert.equal(jsonResponse(list).total, 1)
  assert.equal(jsonResponse(list).orders[0].id, order.id)

  const detail = await invoke(handler, { url: `/api/recharge/orders/${order.id}?token=user-token` })
  assert.equal(detail.statusCode, 200)
  assert.equal(jsonResponse(detail).order.id, order.id)
  assert.equal(JSON.stringify(jsonResponse(detail)).includes(validPngBase64), false)

  const adminDetail = await invoke(handler, { url: `/api/recharge/orders/${order.id}?token=admin-token` })
  assert.equal(adminDetail.statusCode, 200)
  assert.equal(jsonResponse(adminDetail).order.id, order.id)
  store.close()
})

test('user recharge api rejects amount spoofing and cross-user proof access', async () => {
  const { store, handler } = buildHarness()
  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 100 元',
      amount: 100,
      currency: 'CNY',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  const planId = jsonResponse(createdPlan).plan.id

  for (const spoofedBody of [
    { plan_id: planId, amount: 1 },
    { plan_id: planId, currency: 'USD' },
    { plan_id: planId, status: 'credited' },
    { plan_id: planId, user_id: '2' },
    { plan_id: planId, admin_note: 'approve me' },
    { plan_id: planId, sub2api_redeem_id: 'redeem-evil' },
  ]) {
    const spoofed = await invoke(handler, {
      method: 'POST',
      url: '/api/recharge/orders?token=user-token',
      body: JSON.stringify(spoofedBody),
    })
    assert.equal(spoofed.statusCode, 400)
    assert.equal(jsonResponse(spoofed).error, '充值订单只能提交方案 ID')
  }

  const createdOrder = await invoke(handler, {
    method: 'POST',
    url: '/api/recharge/orders?token=user-token',
    body: JSON.stringify({ plan_id: planId }),
  })
  assert.equal(createdOrder.statusCode, 201)
  const orderId = jsonResponse(createdOrder).order.id

  const submitted = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${orderId}/proof?token=user-token`,
    body: JSON.stringify({
      payment_reference: 'pay-owner',
      proof_image: imagePayload(),
    }),
  })
  assert.equal(submitted.statusCode, 200)

  const otherDetail = await invoke(handler, { url: `/api/recharge/orders/${orderId}?token=other-token` })
  assert.equal(otherDetail.statusCode, 404)

  const otherProof = await invoke(handler, { url: `/api/recharge/orders/${orderId}/proof?token=other-token` })
  assert.equal(otherProof.statusCode, 404)

  const otherList = await invoke(handler, { url: '/api/recharge/orders?token=other-token' })
  assert.equal(otherList.statusCode, 200)
  assert.equal(jsonResponse(otherList).total, 0)
  store.close()
})

test('user recharge api deletes own order history and cascades proof', async () => {
  const { store, handler } = buildHarness()
  const { order } = await createRechargeOrderWithProof(handler)

  const deleted = await invoke(handler, {
    method: 'DELETE',
    url: `/api/recharge/orders/${order.id}?token=user-token`,
  })
  assert.equal(deleted.statusCode, 200)
  assert.deepEqual(jsonResponse(deleted), { deleted: true, id: order.id })

  const list = await invoke(handler, { url: '/api/recharge/orders?token=user-token' })
  assert.equal(list.statusCode, 200)
  assert.equal(jsonResponse(list).total, 0)

  const detail = await invoke(handler, { url: `/api/recharge/orders/${order.id}?token=user-token` })
  assert.equal(detail.statusCode, 404)

  const proof = await invoke(handler, { url: `/api/recharge/orders/${order.id}/proof?token=user-token` })
  assert.equal(proof.statusCode, 404)
  store.close()
})

test('user recharge api hides cross-user delete and preserves owner order', async () => {
  const { store, handler } = buildHarness()
  const { order } = await createRechargeOrderWithProof(handler)

  const forbidden = await invoke(handler, {
    method: 'DELETE',
    url: `/api/recharge/orders/${order.id}?token=other-token`,
  })
  assert.equal(forbidden.statusCode, 404)

  const ownerDetail = await invoke(handler, { url: `/api/recharge/orders/${order.id}?token=user-token` })
  assert.equal(ownerDetail.statusCode, 200)
  assert.equal(jsonResponse(ownerDetail).order.id, order.id)

  const ownerList = await invoke(handler, { url: '/api/recharge/orders?token=user-token' })
  assert.equal(ownerList.statusCode, 200)
  assert.deepEqual(jsonResponse(ownerList).orders.map((item) => item.id), [order.id])
  store.close()
})

test('admin recharge api deletes any user order and forbids non-admin delete', async () => {
  const { store, handler } = buildRechargeAdminHarness()
  const first = await createRechargeOrderWithProof(handler)
  const second = await createRechargeOrderWithProof(handler, {
    token: 'other-token',
    title: '固定 100 元',
    amount: 100,
    paymentReference: 'pay-admin-delete-002',
  })

  const forbidden = await invoke(handler, {
    method: 'DELETE',
    url: `/api/admin/recharge/orders/${first.order.id}?token=user-token`,
  })
  assert.equal(forbidden.statusCode, 403)

  const deleted = await invoke(handler, {
    method: 'DELETE',
    url: `/api/admin/recharge/orders/${second.order.id}?token=admin-token`,
  })
  assert.equal(deleted.statusCode, 200)
  assert.deepEqual(jsonResponse(deleted), { deleted: true, id: second.order.id })

  const adminList = await invoke(handler, { url: '/api/admin/recharge/orders?token=admin-token' })
  assert.equal(adminList.statusCode, 200)
  assert.deepEqual(jsonResponse(adminList).orders.map((order) => order.id), [first.order.id])

  const deletedDetail = await invoke(handler, { url: `/api/admin/recharge/orders/${second.order.id}?token=admin-token` })
  assert.equal(deletedDetail.statusCode, 404)
  store.close()
})

test('recharge proof api requires exactly one screenshot and auto-generates payment_reference', async () => {
  const { store, handler } = buildHarness()
  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 30 元',
      amount: 30,
      currency: 'CNY',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  const planId = jsonResponse(createdPlan).plan.id

  async function createOrder() {
    const createdOrder = await invoke(handler, {
      method: 'POST',
      url: '/api/recharge/orders?token=user-token',
      body: JSON.stringify({ plan_id: planId }),
    })
    assert.equal(createdOrder.statusCode, 201)
    return jsonResponse(createdOrder).order.id
  }

  const screenshotOnlyOrderId = await createOrder()
  const screenshotOnly = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${screenshotOnlyOrderId}/proof?token=user-token`,
    body: JSON.stringify({ proof_image: imagePayload() }),
  })
  assert.equal(screenshotOnly.statusCode, 200)
  assert.equal(jsonResponse(screenshotOnly).order.payment_reference, `AUTO-${screenshotOnlyOrderId}`)

  const missingImage = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${await createOrder()}/proof?token=user-token`,
    body: JSON.stringify({ payment_reference: 'pay-missing-image' }),
  })
  assert.equal(missingImage.statusCode, 400)
  assert.equal(jsonResponse(missingImage).error, '请上传付款凭证')

  const tooManyImages = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${await createOrder()}/proof?token=user-token`,
    body: JSON.stringify({
      payment_reference: 'pay-many',
      proof_image: [imagePayload(), imagePayload()],
    }),
  })
  assert.equal(tooManyImages.statusCode, 400)
  assert.equal(jsonResponse(tooManyImages).error, '请上传且仅上传一张付款凭证')

  const invalidImage = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${await createOrder()}/proof?token=user-token`,
    body: JSON.stringify({
      payment_reference: 'pay-invalid',
      proof_image: imagePayload({ data: 'not base64!' }),
    }),
  })
  assert.equal(invalidImage.statusCode, 400)
  assert.equal(jsonResponse(invalidImage).error, '图片 base64 格式无效')

  const spoofedFields = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${await createOrder()}/proof?token=user-token`,
    body: JSON.stringify({
      payment_reference: 'pay-spoof',
      proof_image: imagePayload(),
      status: 'credited',
    }),
  })
  assert.equal(spoofedFields.statusCode, 400)
  assert.equal(jsonResponse(spoofedFields).error, '付款凭证只能提交截图和可选流水号')
  store.close()
})

test('recharge proof api notifies once after submitted proof without changing response', async () => {
  const notifications = []
  const loggerWarnings = []
  const pushPlusNotifier = {
    async notifyRechargeSubmitted(payload) {
      notifications.push(payload)
      if (notifications.length === 1) return { ok: true, skipped: false, shortCode: 'accepted' }
      return { ok: false, skipped: false, shortCode: 'pushplus_rejected', message: 'PushPlus rejected' }
    },
  }
  const { store, handler } = buildHarnessWithFetch(buildFetch(), {
    publicBasePath: '/iframe/tickets',
    pushPlusNotifier,
    logger: {
      warn(message, details) {
        loggerWarnings.push({ message, details })
      },
    },
  })
  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 30 元',
      amount: 30,
      currency: 'CNY',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  const planId = jsonResponse(createdPlan).plan.id
  const createdOrder = await invoke(handler, {
    method: 'POST',
    url: '/api/recharge/orders?token=user-token',
    body: JSON.stringify({ plan_id: planId }),
  })
  const order = jsonResponse(createdOrder).order
  assert.equal(notifications.length, 0)

  const submitted = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${order.id}/proof?token=user-token`,
    body: JSON.stringify({
      payment_reference: 'pay-notify-001',
      proof_image: imagePayload({ name: 'proof.png' }),
    }),
  })

  assert.equal(submitted.statusCode, 200)
  const submittedOrder = jsonResponse(submitted).order
  assert.equal(submittedOrder.status, 'submitted')
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].order.id, order.id)
  assert.equal(notifications[0].order.status, 'submitted')
  assert.equal(notifications[0].order.payment_reference, 'pay-notify-001')
  assert.equal(notifications[0].actor.id, '1')
  assert.equal(notifications[0].reviewUrl, '/iframe/tickets/payments')
  assert.equal(notifications[0].reviewUrl.includes('token='), false)
  assert.equal(notifications[0].reviewUrl.includes('admin-token'), false)
  const secondOrder = jsonResponse(await invoke(handler, {
    method: 'POST',
    url: '/api/recharge/orders?token=user-token',
    body: JSON.stringify({ plan_id: planId }),
  })).order
  const rejectedResult = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${secondOrder.id}/proof?token=user-token`,
    body: JSON.stringify({ proof_image: imagePayload() }),
  })
  assert.equal(rejectedResult.statusCode, 200)
  assert.equal(jsonResponse(rejectedResult).order.status, 'submitted')
  await nextTick()
  assert.equal(notifications.length, 2)
  assert.equal(loggerWarnings.length, 1)
  assert.equal(loggerWarnings[0].details.shortCode, 'pushplus_rejected')
  store.close()
})

test('recharge proof api ignores notifier failures and skips invalid duplicate unauthorized states', async () => {
  const notifications = []
  const loggerWarnings = []
  const pushPlusNotifier = {
    async notifyRechargeSubmitted(payload) {
      notifications.push(payload)
      throw new Error('push failed with pushplus-secret-token')
    },
  }
  const { store, handler } = buildHarnessWithFetch(buildFetch(), {
    pushPlusNotifier,
    pushPlusToken: 'pushplus-secret-token',
    logger: {
      warn(message, details) {
        loggerWarnings.push({ message, details })
      },
    },
  })
  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 60 元',
      amount: 60,
      currency: 'CNY',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  const planId = jsonResponse(createdPlan).plan.id
  const createdOrder = await invoke(handler, {
    method: 'POST',
    url: '/api/recharge/orders?token=user-token',
    body: JSON.stringify({ plan_id: planId }),
  })
  const orderId = jsonResponse(createdOrder).order.id

  const invalidProof = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${orderId}/proof?token=user-token`,
    body: JSON.stringify({ proof_image: imagePayload({ data: 'not base64!' }) }),
  })
  assert.equal(invalidProof.statusCode, 400)
  assert.equal(notifications.length, 0)

  const unauthorizedProof = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${orderId}/proof?token=other-token`,
    body: JSON.stringify({ proof_image: imagePayload() }),
  })
  assert.equal(unauthorizedProof.statusCode, 404)
  assert.equal(notifications.length, 0)

  const submitted = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${orderId}/proof?token=user-token`,
    body: JSON.stringify({
      payment_reference: 'pay-failing-notifier',
      proof_image: imagePayload(),
    }),
  })
  assert.equal(submitted.statusCode, 200)
  assert.equal(jsonResponse(submitted).order.status, 'submitted')
  assert.equal(JSON.stringify(jsonResponse(submitted)).includes('pushplus-secret-token'), false)
  assert.equal(notifications.length, 1)
  await nextTick()
  assert.equal(loggerWarnings.length, 1)
  assert.equal(JSON.stringify(loggerWarnings).includes('pushplus-secret-token'), false)

  const duplicate = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${orderId}/proof?token=user-token`,
    body: JSON.stringify({ proof_image: imagePayload() }),
  })
  assert.equal(duplicate.statusCode, 400)
  assert.equal(notifications.length, 1)

  const adminClient = {
    async createAndRedeemBalance(input) {
      return { redeem_code: { id: 'redeem-notify-skip', code: `ticket_recharge_${input.orderId}` } }
    },
  }
  const approvedHarness = buildRechargeAdminHarness({
    adminClient,
    pushPlusNotifier,
    pushPlusToken: 'pushplus-secret-token',
    logger: {
      warn(message, details) {
        loggerWarnings.push({ message, details })
      },
    },
  })
  const approvedOrder = await createRechargeOrderWithProof(approvedHarness.handler, {
    paymentReference: 'pay-approval-skip',
  })
  assert.equal(notifications.length, 2)
  const approved = await invoke(approvedHarness.handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${approvedOrder.order.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: 'ok' }),
  })
  assert.equal(approved.statusCode, 200)
  assert.equal(notifications.length, 2)
  const rejectedOrder = await createRechargeOrderWithProof(approvedHarness.handler, {
    paymentReference: 'pay-reject-skip',
  })
  assert.equal(notifications.length, 3)
  const rejected = await invoke(approvedHarness.handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${rejectedOrder.order.id}/reject?token=admin-token`,
    body: JSON.stringify({ reason: 'not paid' }),
  })
  assert.equal(rejected.statusCode, 200)
  assert.equal(notifications.length, 3)
  const retryCredit = await invoke(approvedHarness.handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${rejectedOrder.order.id}/retry-credit?token=admin-token`,
    body: JSON.stringify({ note: 'retry' }),
  })
  assert.equal(retryCredit.statusCode, 400)
  assert.equal(notifications.length, 3)
  assert.equal(JSON.stringify(loggerWarnings).includes('pushplus-secret-token'), false)
  approvedHarness.store.close()
  store.close()
})

test('user recharge api hides disabled plan and denies disabled qr', async () => {
  const { store, handler } = buildHarness()
  const enabledPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '启用方案',
      amount: 20,
      currency: 'CNY',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  const disabledPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '停用方案',
      amount: 40,
      currency: 'CNY',
      enabled: false,
      sort_order: 20,
      qr_image: imagePayload(),
    }),
  })
  const enabledId = jsonResponse(enabledPlan).plan.id
  const disabledId = jsonResponse(disabledPlan).plan.id

  const userPlans = await invoke(handler, { url: '/api/recharge/plans?token=user-token' })
  assert.equal(userPlans.statusCode, 200)
  assert.deepEqual(jsonResponse(userPlans).plans.map((plan) => plan.id), [enabledId])

  const disabledQr = await invoke(handler, { url: `/api/recharge/plans/${disabledId}/qr?token=user-token` })
  assert.equal(disabledQr.statusCode, 404)

  const disabledOrder = await invoke(handler, {
    method: 'POST',
    url: '/api/recharge/orders?token=user-token',
    body: JSON.stringify({ plan_id: disabledId }),
  })
  assert.equal(disabledOrder.statusCode, 404)

  const adminDisabledQr = await invoke(handler, { url: `/api/recharge/plans/${disabledId}/qr?token=admin-token` })
  assert.equal(adminDisabledQr.statusCode, 200)
  assert.equal(adminDisabledQr.headers['Content-Type'], 'image/png')
  store.close()
})

test('admin recharge review api lists details filters and forbids non admins', async () => {
  const { store, handler } = buildRechargeAdminHarness()
  const first = await createRechargeOrderWithProof(handler, {
    token: 'user-token',
    title: '固定 50 元',
    amount: 50,
    paymentReference: 'pay-filter-001',
  })
  const second = await createRechargeOrderWithProof(handler, {
    token: 'other-token',
    title: '固定 100 元',
    amount: 100,
    paymentReference: 'pay-filter-002',
  })

  const forbiddenList = await invoke(handler, { url: '/api/admin/recharge/orders?token=user-token' })
  assert.equal(forbiddenList.statusCode, 403)
  const forbiddenDetail = await invoke(handler, { url: `/api/admin/recharge/orders/${first.order.id}?token=user-token` })
  assert.equal(forbiddenDetail.statusCode, 403)

  const all = await invoke(handler, { url: '/api/admin/recharge/orders?token=admin-token' })
  assert.equal(all.statusCode, 200)
  assert.equal(jsonResponse(all).total, 2)

  const byStatus = await invoke(handler, { url: '/api/admin/recharge/orders?token=admin-token&status=submitted' })
  assert.equal(byStatus.statusCode, 200)
  assert.deepEqual(jsonResponse(byStatus).orders.map((order) => order.status), ['submitted', 'submitted'])

  const byUser = await invoke(handler, { url: '/api/admin/recharge/orders?token=admin-token&user_id=1' })
  assert.equal(byUser.statusCode, 200)
  assert.deepEqual(jsonResponse(byUser).orders.map((order) => order.id), [first.order.id])

  const byPlan = await invoke(handler, { url: `/api/admin/recharge/orders?token=admin-token&plan_id=${second.plan.id}` })
  assert.equal(byPlan.statusCode, 200)
  assert.deepEqual(jsonResponse(byPlan).orders.map((order) => order.id), [second.order.id])

  const byReference = await invoke(handler, { url: '/api/admin/recharge/orders?token=admin-token&payment_reference=filter-002' })
  assert.equal(byReference.statusCode, 200)
  assert.deepEqual(jsonResponse(byReference).orders.map((order) => order.id), [second.order.id])

  const byQuery = await invoke(handler, { url: '/api/admin/recharge/orders?token=admin-token&q=固定%2050' })
  assert.equal(byQuery.statusCode, 200)
  assert.deepEqual(jsonResponse(byQuery).orders.map((order) => order.id), [first.order.id])

  const byDate = await invoke(handler, {
    url: `/api/admin/recharge/orders?token=admin-token&created_from=${encodeURIComponent(first.order.created_at)}&created_to=${encodeURIComponent(second.order.updated_at)}`,
  })
  assert.equal(byDate.statusCode, 200)
  assert.equal(jsonResponse(byDate).total, 2)

  const detail = await invoke(handler, { url: `/api/admin/recharge/orders/${first.order.id}?token=admin-token` })
  assert.equal(detail.statusCode, 200)
  assert.equal(jsonResponse(detail).order.id, first.order.id)
  assert.equal(jsonResponse(detail).order.payment_reference, 'pay-filter-001')
  store.close()
})

test('admin recharge credit api approves submitted proof through sub2api', async () => {
  const calls = []
  const adminClient = {
    async createAndRedeemBalance(input) {
      calls.push(input)
      return {
        redeem_code: { id: 'redeem-1', code: `ticket_recharge_${input.orderId}` },
        balance: { user_id: input.userId, value: input.amount },
      }
    },
  }
  const { store, handler } = buildRechargeAdminHarness({ adminClient })
  const { order } = await createRechargeOrderWithProof(handler, {
    paymentReference: 'pay-approve-001',
  })
  const originalCode = order.redeem_code

  const approved = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: '确认到账' }),
  })
  assert.equal(approved.statusCode, 200)
  const credited = jsonResponse(approved).order
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    orderId: order.id,
    userId: 1,
    amount: 50,
    notes: `工单充值 ${order.id} 确认到账`,
    attempt: 1,
  })
  assert.equal(credited.status, 'credited')
  assert.equal(credited.id, order.id)
  assert.equal(credited.redeem_code, originalCode)
  assert.equal(credited.credit_attempt_count, 1)
  assert.equal(credited.sub2api_error, '')
  assert.equal(JSON.stringify(credited).includes('test-admin-key'), false)

  const detail = await invoke(handler, { url: `/api/admin/recharge/orders/${order.id}?token=admin-token` })
  assert.equal(jsonResponse(detail).order.status, 'credited')
  assert.equal(jsonResponse(detail).order.redeem_code, originalCode)
  assert.equal(jsonResponse(detail).order.sub2api_redeem_id, 'redeem-1')
  assert.deepEqual(jsonResponse(detail).order.sub2api_result, {
    redeem_code: { id: 'redeem-1', code: `ticket_recharge_${order.id}` },
    balance: { user_id: 1, value: 50 },
  })

  const adminList = await invoke(handler, { url: '/api/admin/recharge/orders?token=admin-token' })
  assert.equal(adminList.statusCode, 200)
  assert.equal(jsonResponse(adminList).orders[0].sub2api_redeem_id, 'redeem-1')
  assert.deepEqual(jsonResponse(adminList).orders[0].sub2api_result, {
    redeem_code: { id: 'redeem-1', code: `ticket_recharge_${order.id}` },
    balance: { user_id: 1, value: 50 },
  })

  const userDetail = await invoke(handler, { url: `/api/recharge/orders/${order.id}?token=user-token` })
  assert.equal(userDetail.statusCode, 200)
  assert.equal(jsonResponse(userDetail).order.status, 'credited')
  assert.equal(jsonResponse(userDetail).order.redeem_code, originalCode)
  assertNoRechargeCreditAdminFields(jsonResponse(userDetail).order, ['redeem-1', 'sub2api_result'])

  const userList = await invoke(handler, { url: '/api/recharge/orders?token=user-token' })
  assert.equal(userList.statusCode, 200)
  assert.equal(jsonResponse(userList).orders[0].status, 'credited')
  assertNoRechargeCreditAdminFields(jsonResponse(userList).orders[0], ['redeem-1', 'sub2api_result'])
  store.close()
})

test('split payment credit recharge pays 1 CNY and credits value 10', async () => {
  const calls = []
  const adminClient = {
    async createAndRedeemBalance(input) {
      calls.push(input)
      return {
        redeem_code: { id: 'redeem-split', code: `ticket_recharge_${input.orderId}` },
        balance: { user_id: input.userId, value: input.amount },
      }
    },
  }
  const { store, handler } = buildRechargeAdminHarness({ adminClient })

  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: 'split payment credit plan',
      payment_amount: 1,
      payment_currency: 'CNY',
      credit_amount: 10,
      credit_currency: 'USD',
      instructions: 'pay CNY, credit USD balance value',
      enabled: true,
      sort_order: 1,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(createdPlan.statusCode, 201)
  const plan = jsonResponse(createdPlan).plan
  assert.equal(plan.amount, 1)
  assert.equal(plan.currency, 'CNY')
  assert.equal(plan.payment_amount, 1)
  assert.equal(plan.payment_currency, 'CNY')
  assert.equal(plan.credit_amount, 10)
  assert.equal(plan.credit_currency, 'USD')

  const publicPlans = await invoke(handler, { url: '/api/recharge/plans?token=user-token' })
  assert.equal(publicPlans.statusCode, 200)
  assert.deepEqual(jsonResponse(publicPlans).plans.map((publicPlan) => ({
    id: publicPlan.id,
    payment_amount: publicPlan.payment_amount,
    payment_currency: publicPlan.payment_currency,
    credit_amount: publicPlan.credit_amount,
    credit_currency: publicPlan.credit_currency,
    amount: publicPlan.amount,
    currency: publicPlan.currency,
    title: publicPlan.title,
    instructions: publicPlan.instructions,
    qr_url: publicPlan.qr_url,
  })), [{
    id: plan.id,
    payment_amount: 1,
    payment_currency: 'CNY',
    credit_amount: 10,
    credit_currency: 'USD',
    amount: 1,
    currency: 'CNY',
    title: 'split payment credit plan',
    instructions: 'pay CNY, credit USD balance value',
    qr_url: `/api/recharge/plans/${plan.id}/qr`,
  }])
  assert.equal(Object.hasOwn(jsonResponse(publicPlans).plans[0], 'qr_image'), false)
  assert.equal(Object.hasOwn(jsonResponse(publicPlans).plans[0], 'created_by_id'), false)
  assert.equal(JSON.stringify(jsonResponse(publicPlans)).includes(validPngBase64), false)

  const createdOrder = await invoke(handler, {
    method: 'POST',
    url: '/api/recharge/orders?token=user-token',
    body: JSON.stringify({ plan_id: plan.id }),
  })
  assert.equal(createdOrder.statusCode, 201)
  const order = jsonResponse(createdOrder).order
  assert.equal(order.amount, 1)
  assert.equal(order.currency, 'CNY')
  assert.equal(order.payment_amount, 1)
  assert.equal(order.payment_currency, 'CNY')
  assert.equal(order.credit_amount, 10)
  assert.equal(order.credit_currency, 'USD')

  const submitted = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${order.id}/proof?token=user-token`,
    body: JSON.stringify({
      payment_reference: 'pay-split-credit-001',
      proof_image: imagePayload(),
    }),
  })
  assert.equal(submitted.statusCode, 200)

  const approved = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: '到账 1 CNY，发放 10' }),
  })
  assert.equal(approved.statusCode, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].amount, 10)
  assert.equal(Object.hasOwn(calls[0], 'currency'), false)
  assert.equal(jsonResponse(approved).order.sub2api_result.balance.value, 10)
  store.close()
})

test('split payment credit recharge accepts legacy only and rejects mixed or invalid money', async () => {
  const { store, handler } = buildRechargeAdminHarness()

  const legacy = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: 'split payment credit legacy plan',
      amount: 8,
      currency: 'CNY',
      enabled: true,
      sort_order: 8,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(legacy.statusCode, 201)
  assert.equal(jsonResponse(legacy).plan.payment_amount, 8)
  assert.equal(jsonResponse(legacy).plan.credit_amount, 8)

  const mixed = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: 'split payment credit mixed plan',
      amount: 1,
      currency: 'CNY',
      payment_amount: 1,
      payment_currency: 'CNY',
      credit_amount: 10,
      credit_currency: 'USD',
      enabled: true,
      sort_order: 1,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(mixed.statusCode, 400)
  assert.match(jsonResponse(mixed).error, /不能同时提交旧版金额字段和拆分金额字段/)

  const partial = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: 'split payment credit partial plan',
      payment_amount: 1,
      payment_currency: 'CNY',
      credit_amount: 10,
      enabled: true,
      sort_order: 1,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(partial.statusCode, 400)
  assert.match(jsonResponse(partial).error, /拆分金额字段必须同时提交/)

  for (const [name, payload, message] of [
    ['negative payment amount', { payment_amount: -1, payment_currency: 'CNY', credit_amount: 10, credit_currency: 'USD' }, /付款金额必须大于 0/],
    ['non-numeric payment amount', { payment_amount: 'NaN', payment_currency: 'CNY', credit_amount: 10, credit_currency: 'USD' }, /付款金额必须大于 0/],
    ['negative credit amount', { payment_amount: 1, payment_currency: 'CNY', credit_amount: -10, credit_currency: 'USD' }, /发放金额必须大于 0/],
    ['non-numeric credit amount', { payment_amount: 1, payment_currency: 'CNY', credit_amount: 'NaN', credit_currency: 'USD' }, /发放金额必须大于 0/],
  ]) {
    const invalidMoney = await invoke(handler, {
      method: 'POST',
      url: '/api/admin/recharge/plans?token=admin-token',
      body: JSON.stringify({
        title: `split payment credit invalid ${name}`,
        ...payload,
        enabled: true,
        sort_order: 1,
        qr_image: imagePayload(),
      }),
    })
    assert.equal(invalidMoney.statusCode, 400, name)
    assert.match(jsonResponse(invalidMoney).error, message, name)
  }
  store.close()
})

test('admin recharge credit api rejects invalid states without sub2api calls', async () => {
  const calls = []
  const adminClient = {
    async createAndRedeemBalance(input) {
      calls.push(input)
      return { redeem_code: { id: 'redeem-state', code: `ticket_recharge_${input.orderId}` } }
    },
  }
  const { store, handler } = buildRechargeAdminHarness({ adminClient })
  const createdPlan = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 70 元',
      amount: 70,
      currency: 'CNY',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  const planId = jsonResponse(createdPlan).plan.id
  const awaiting = await invoke(handler, {
    method: 'POST',
    url: '/api/recharge/orders?token=user-token',
    body: JSON.stringify({ plan_id: planId }),
  })
  const awaitingOrder = jsonResponse(awaiting).order

  const approveBeforeProof = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${awaitingOrder.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: 'bad' }),
  })
  assert.equal(approveBeforeProof.statusCode, 400)
  assert.equal(calls.length, 0)

  const nonAdminApprove = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${awaitingOrder.id}/approve?token=user-token`,
    body: JSON.stringify({ note: 'bad' }),
  })
  assert.equal(nonAdminApprove.statusCode, 403)
  assert.equal(calls.length, 0)

  const rejectWithoutReason = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${awaitingOrder.id}/reject?token=admin-token`,
    body: JSON.stringify({ reason: '   ' }),
  })
  assert.equal(rejectWithoutReason.statusCode, 400)
  assert.equal(calls.length, 0)

  const submitted = await invoke(handler, {
    method: 'POST',
    url: `/api/recharge/orders/${awaitingOrder.id}/proof?token=user-token`,
    body: JSON.stringify({
      payment_reference: 'pay-state-001',
      proof_image: imagePayload(),
    }),
  })
  assert.equal(submitted.statusCode, 200)
  const approved = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${awaitingOrder.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: 'ok' }),
  })
  assert.equal(approved.statusCode, 200)
  assert.equal(jsonResponse(approved).order.status, 'credited')
  assert.equal(calls.length, 1)

  const reapprove = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${awaitingOrder.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: 'again' }),
  })
  assert.equal(reapprove.statusCode, 400)
  assert.equal(calls.length, 1)

  const rejectCredited = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${awaitingOrder.id}/reject?token=admin-token`,
    body: JSON.stringify({ reason: 'late reject' }),
  })
  assert.equal(rejectCredited.statusCode, 400)

  const retryCredited = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${awaitingOrder.id}/retry-credit?token=admin-token`,
    body: JSON.stringify({ note: 'again' }),
  })
  assert.equal(retryCredited.statusCode, 400)
  assert.equal(calls.length, 1)
  store.close()
})

test('admin recharge credit api records failure and retries', async () => {
  const calls = []
  const adminClient = {
    async createAndRedeemBalance(input) {
      calls.push(input)
      if (calls.length === 1) {
        throw Object.assign(new Error('upstream 500'), { status: 502 })
      }
      return { redeem_code: { id: 'redeem-retry', code: `ticket_recharge_${input.orderId}` } }
    },
  }
  const { store, handler } = buildRechargeAdminHarness({ adminClient })
  const { order } = await createRechargeOrderWithProof(handler, {
    paymentReference: 'pay-retry-001',
  })

  const failed = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: '第一次' }),
  })
  assert.equal(failed.statusCode, 502)
  assert.equal(calls.length, 1)
  const failedPayload = jsonResponse(failed)
  assert.equal(failedPayload.error, 'upstream 500')
  const failedOrder = failedPayload.order
  assert.equal(failedOrder.status, 'credit_failed')
  assert.equal(failedOrder.redeem_code, order.redeem_code)
  assert.equal(failedOrder.credit_attempt_count, 1)
  assert.equal(failedOrder.sub2api_error, 'upstream 500')

  const retried = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/retry-credit?token=admin-token`,
    body: JSON.stringify({ note: '重试' }),
  })
  assert.equal(retried.statusCode, 200)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].orderId, order.id)
  assert.equal(calls[1].attempt, 2)
  const retriedOrder = jsonResponse(retried).order
  assert.equal(retriedOrder.status, 'credited')
  assert.equal(retriedOrder.redeem_code, order.redeem_code)
  assert.equal(retriedOrder.credit_attempt_count, 2)
  assert.equal(retriedOrder.sub2api_error, '')
  store.close()
})

test('admin recharge credit api records invalid empty success as failure and retries', async () => {
  const calls = []
  const adminClient = {
    async createAndRedeemBalance(input) {
      calls.push(input)
      if (calls.length === 1) return null
      if (calls.length === 2) return {}
      if (calls.length === 3) return { code: 0 }
      if (calls.length === 4) return { data: { code: 0 } }
      return { redeem_code: { id: 'redeem-recovered', code: `ticket_recharge_${input.orderId}` } }
    },
  }
  const { store, handler } = buildRechargeAdminHarness({ adminClient })
  const { order } = await createRechargeOrderWithProof(handler, {
    paymentReference: 'pay-empty-success-001',
  })

  const failed = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: '第一次' }),
  })
  assert.equal(failed.statusCode, 502)
  assert.equal(calls.length, 1)
  const failedPayload = jsonResponse(failed)
  assert.match(failedPayload.error, /Sub2API 管理接口未返回有效兑换码结果/)
  const failedOrder = failedPayload.order
  assert.equal(failedOrder.status, 'credit_failed')
  assert.equal(failedOrder.redeem_code, order.redeem_code)
  assert.equal(failedOrder.credit_attempt_count, 1)
  assert.equal(failedOrder.credited_at, null)
  assert.match(failedOrder.sub2api_error, /Sub2API 管理接口未返回有效兑换码结果/)

  const failedAgain = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/retry-credit?token=admin-token`,
    body: JSON.stringify({ note: '第二次' }),
  })
  assert.equal(failedAgain.statusCode, 502)
  assert.equal(calls.length, 2)
  const failedAgainOrder = jsonResponse(failedAgain).order
  assert.equal(failedAgainOrder.status, 'credit_failed')
  assert.equal(failedAgainOrder.credit_attempt_count, 2)
  assert.equal(failedAgainOrder.credited_at, null)

  const failedStatusEnvelope = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/retry-credit?token=admin-token`,
    body: JSON.stringify({ note: '第三次' }),
  })
  assert.equal(failedStatusEnvelope.statusCode, 502)
  assert.equal(calls.length, 3)
  const failedStatusEnvelopeOrder = jsonResponse(failedStatusEnvelope).order
  assert.equal(failedStatusEnvelopeOrder.status, 'credit_failed')
  assert.equal(failedStatusEnvelopeOrder.credit_attempt_count, 3)
  assert.equal(failedStatusEnvelopeOrder.credited_at, null)

  const failedNestedStatusEnvelope = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/retry-credit?token=admin-token`,
    body: JSON.stringify({ note: '第四次' }),
  })
  assert.equal(failedNestedStatusEnvelope.statusCode, 502)
  assert.equal(calls.length, 4)
  const failedNestedStatusEnvelopeOrder = jsonResponse(failedNestedStatusEnvelope).order
  assert.equal(failedNestedStatusEnvelopeOrder.status, 'credit_failed')
  assert.equal(failedNestedStatusEnvelopeOrder.credit_attempt_count, 4)
  assert.equal(failedNestedStatusEnvelopeOrder.credited_at, null)

  const recovered = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/retry-credit?token=admin-token`,
    body: JSON.stringify({ note: '第五次' }),
  })
  assert.equal(recovered.statusCode, 200)
  assert.equal(calls.length, 5)
  const recoveredOrder = jsonResponse(recovered).order
  assert.equal(recoveredOrder.status, 'credited')
  assert.equal(recoveredOrder.credit_attempt_count, 5)
  assert.equal(recoveredOrder.sub2api_redeem_id, 'redeem-recovered')
  assert.notEqual(recoveredOrder.credited_at, null)
  store.close()
})

test('admin recharge credit api handles same code different user conflict', async () => {
  const adminClient = {
    async createAndRedeemBalance() {
      throw Object.assign(new Error('redeem code already used by another user'), { status: 409 })
    },
  }
  const { store, handler } = buildRechargeAdminHarness({ adminClient })
  const { order } = await createRechargeOrderWithProof(handler, {
    paymentReference: 'pay-conflict-001',
  })

  const conflict = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${order.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: '确认到账' }),
  })
  assert.equal(conflict.statusCode, 502)
  const conflicted = jsonResponse(conflict).order
  assert.equal(conflicted.status, 'credit_failed')
  assert.match(conflicted.sub2api_error, /高危/)
  assert.match(conflicted.sub2api_error, /兑换码冲突/)
  assert.equal(conflicted.redeem_code, order.redeem_code)

  const detail = await invoke(handler, { url: `/api/admin/recharge/orders/${order.id}?token=admin-token` })
  assert.equal(jsonResponse(detail).order.status, 'credit_failed')
  assert.match(jsonResponse(detail).order.sub2api_error, /高危/)

  const adminList = await invoke(handler, { url: '/api/admin/recharge/orders?token=admin-token' })
  assert.equal(adminList.statusCode, 200)
  assert.equal(jsonResponse(adminList).orders[0].sub2api_error, jsonResponse(detail).order.sub2api_error)
  assert.equal(jsonResponse(adminList).orders[0].credit_attempt_count, 1)

  const userDetail = await invoke(handler, { url: `/api/recharge/orders/${order.id}?token=user-token` })
  assert.equal(userDetail.statusCode, 200)
  assert.equal(jsonResponse(userDetail).order.status, 'credit_failed')
  assert.equal(jsonResponse(userDetail).order.redeem_code, order.redeem_code)
  assertNoRechargeCreditAdminFields(jsonResponse(userDetail).order, ['高危：Sub2API 兑换码冲突'])

  const userList = await invoke(handler, { url: '/api/recharge/orders?token=user-token' })
  assert.equal(userList.statusCode, 200)
  assert.equal(jsonResponse(userList).orders[0].status, 'credit_failed')
  assert.equal(jsonResponse(userList).orders[0].redeem_code, order.redeem_code)
  assertNoRechargeCreditAdminFields(jsonResponse(userList).orders[0], ['高危：Sub2API 兑换码冲突'])
  store.close()
})

test('admin role variants can see all submitted tickets', async () => {
  const { store, handler } = buildHarness()
  const aliceTicket = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: 'Alice 工单', category: 'api', priority: 'normal', content: 'Alice 的问题' }),
  })
  const bobTicket = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=other-token',
    body: JSON.stringify({ title: 'Bob 工单', category: 'billing', priority: 'high', content: 'Bob 的问题' }),
  })
  assert.equal(aliceTicket.statusCode, 201)
  assert.equal(bobTicket.statusCode, 201)

  const flagAdminList = await invoke(handler, { url: '/api/tickets?token=flag-admin-token' })
  assert.equal(jsonResponse(flagAdminList).total, 2)

  const channelAdminList = await invoke(handler, { url: '/api/tickets?token=channel-admin-token' })
  assert.equal(jsonResponse(channelAdminList).total, 2)
  store.close()
})

test('SSE requires auth and streams scoped ticket mutation events', async () => {
  const { store, handler } = buildHarness()

  const missing = await invoke(handler, { url: '/api/events' })
  assert.equal(missing.statusCode, 401)

  const { req: ownerReq, res: ownerEvents } = await connectSse(handler, { url: '/api/events?token=user-token' })
  const { req: otherReq, res: otherEvents } = await connectSse(handler, { url: '/api/events?token=other-token' })
  const { req: adminReq, res: adminEvents } = await connectSse(handler, { url: '/api/events?token=admin-token' })
  assert.equal(ownerEvents.statusCode, 200)
  assert.match(ownerEvents.headers['Content-Type'], /^text\/event-stream/)
   assert.equal(ownerEvents.headers['Cache-Control'], 'no-cache, no-transform')
   assert.equal(ownerEvents.headers['X-Accel-Buffering'], 'no')
   assert.match(ownerEvents.chunks[0], /^:\s{2048}\n$/)
   assert.equal(ownerEvents.chunks[1], ': connected\n\n')
  assert.equal(parseSseEvents(ownerEvents).at(0).data.type, 'connected')

  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: '实时工单', category: 'api', priority: 'normal', content: '创建后推送' }),
  })
  assert.equal(created.statusCode, 201)
  const ticketId = jsonResponse(created).ticket.id
  const createdEvent = await waitForSseEvent(ownerEvents, (entry) => entry.data.type === 'ticket_created')
  assert.equal(createdEvent.event, 'ticket_event')
  assert.equal(createdEvent.data.ticket_id, ticketId)
  assert.equal(createdEvent.data.user_id, '1')

  const adminCreatedEvent = await waitForSseEvent(adminEvents, (entry) => entry.data.type === 'ticket_created')
  assert.equal(adminCreatedEvent.data.ticket_id, ticketId)
  assert.equal(parseSseEvents(otherEvents).some((entry) => entry.data.ticket_id === ticketId), false)

  const message = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=admin-token`,
    body: JSON.stringify({ body: '管理员已收到' }),
  })
  assert.equal(message.statusCode, 200)
  const messageEvent = await waitForSseEvent(ownerEvents, (entry) => entry.data.type === 'message_added')
  assert.equal(messageEvent.data.ticket_id, ticketId)
  assert.equal(messageEvent.data.actor_role, 'admin')

  ownerReq.emit('close')
  otherReq.emit('close')
  adminReq.emit('close')
  store.close()
})

test('recharge sse scopes submitted credited rejected and credit_failed order events', async () => {
  const calls = []
  const adminClient = {
    async createAndRedeemBalance(input) {
      calls.push(input)
      if (calls.length === 2) {
        throw Object.assign(new Error('upstream 500'), { status: 502 })
      }
      return { redeem_code: { id: `redeem-${calls.length}`, code: `ticket_recharge_${input.orderId}` } }
    },
  }
  const { store, handler } = buildRechargeAdminHarness({ adminClient })

  const { req: ownerReq, res: ownerEvents } = await connectSse(handler, { url: '/api/events?token=user-token' })
  const { req: otherReq, res: otherEvents } = await connectSse(handler, { url: '/api/events?token=other-token' })
  const { req: adminReq, res: adminEvents } = await connectSse(handler, { url: '/api/events?token=admin-token' })

  const creditedFlow = await createRechargeOrderWithProof(handler, {
    paymentReference: 'pay-sse-credit-001',
  })
  const submittedEvent = await waitForSseEvent(ownerEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'submitted' &&
      entry.data.order_id === creditedFlow.order.id
  })
  assert.deepEqual(submittedEvent.data, {
    type: 'submitted',
    order_id: creditedFlow.order.id,
    plan_id: creditedFlow.order.plan_id,
    user_id: '1',
    status: 'submitted',
    actor_role: 'user',
    actor_id: '1',
  })

  const adminSubmittedEvent = await waitForSseEvent(adminEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'submitted' &&
      entry.data.order_id === creditedFlow.order.id
  })
  assert.equal(adminSubmittedEvent.data.user_id, '1')
  assert.equal(parseSseEvents(otherEvents).some((entry) => {
    return entry.event === 'recharge_event' && entry.data.order_id === creditedFlow.order.id
  }), false)

  const approved = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${creditedFlow.order.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: '确认到账' }),
  })
  assert.equal(approved.statusCode, 200)
  const creditedEvent = await waitForSseEvent(ownerEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'credited' &&
      entry.data.order_id === creditedFlow.order.id
  })
  assert.equal(creditedEvent.data.status, 'credited')
  assert.equal(creditedEvent.data.actor_role, 'admin')
  assert.equal(parseSseEvents(otherEvents).some((entry) => {
    return entry.event === 'recharge_event' && entry.data.order_id === creditedFlow.order.id
  }), false)

  const rejectedFlow = await createRechargeOrderWithProof(handler, {
    paymentReference: 'pay-sse-reject-001',
  })
  const rejected = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${rejectedFlow.order.id}/reject?token=admin-token`,
    body: JSON.stringify({ reason: '截图不清晰' }),
  })
  assert.equal(rejected.statusCode, 200)
  const rejectedEvent = await waitForSseEvent(ownerEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'rejected' &&
      entry.data.order_id === rejectedFlow.order.id
  })
  assert.equal(rejectedEvent.data.status, 'rejected')
  assert.equal(parseSseEvents(adminEvents).some((entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'rejected' &&
      entry.data.order_id === rejectedFlow.order.id
  }), true)
  assert.equal(parseSseEvents(otherEvents).some((entry) => {
    return entry.event === 'recharge_event' && entry.data.order_id === rejectedFlow.order.id
  }), false)

  const failedFlow = await createRechargeOrderWithProof(handler, {
    paymentReference: 'pay-sse-fail-001',
  })
  const failed = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/orders/${failedFlow.order.id}/approve?token=admin-token`,
    body: JSON.stringify({ note: '触发失败' }),
  })
  assert.equal(failed.statusCode, 502)
  const failedEvent = await waitForSseEvent(ownerEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'credit_failed' &&
      entry.data.order_id === failedFlow.order.id
  })
  assert.equal(failedEvent.data.status, 'credit_failed')
  assert.equal(parseSseEvents(adminEvents).some((entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'credit_failed' &&
      entry.data.order_id === failedFlow.order.id
  }), true)
  assert.equal(parseSseEvents(otherEvents).some((entry) => {
    return entry.event === 'recharge_event' && entry.data.order_id === failedFlow.order.id
  }), false)

  ownerReq.emit('close')
  otherReq.emit('close')
  adminReq.emit('close')
  store.close()
})

test('recharge sse scopes plan events without disabled private data for users', async () => {
  const { store, handler } = buildHarness()
  const { req: userReq, res: userEvents } = await connectSse(handler, { url: '/api/events?token=user-token' })
  const { req: adminReq, res: adminEvents } = await connectSse(handler, { url: '/api/events?token=admin-token' })

  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/admin/recharge/plans?token=admin-token',
    body: JSON.stringify({
      title: '固定 50 元',
      amount: 50,
      currency: 'CNY',
      instructions: '扫码付款后上传凭证',
      enabled: true,
      sort_order: 10,
      qr_image: imagePayload(),
    }),
  })
  assert.equal(created.statusCode, 201)
  const planId = jsonResponse(created).plan.id
  const userCreateEvent = await waitForSseEvent(userEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'plan_created' &&
      entry.data.plan_id === planId
  })
  assert.deepEqual(userCreateEvent.data, {
    type: 'plan_created',
    order_id: null,
    plan_id: planId,
    user_id: null,
    status: 'enabled',
    actor_role: 'admin',
    actor_id: '9',
    enabled: true,
  })
  assert.equal(JSON.stringify(userCreateEvent.data).includes(validPngBase64), false)
  assert.equal(JSON.stringify(userCreateEvent.data).includes('扫码付款'), false)

  const patched = await invoke(handler, {
    method: 'PATCH',
    url: `/api/admin/recharge/plans/${planId}?token=admin-token`,
    body: JSON.stringify({ title: '固定 100 元', amount: 100 }),
  })
  assert.equal(patched.statusCode, 200)
  const userUpdateEvent = await waitForSseEvent(userEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'plan_updated' &&
      entry.data.plan_id === planId
  })
  assert.equal(userUpdateEvent.data.enabled, true)
  assert.equal(JSON.stringify(userUpdateEvent.data).includes('固定 100 元'), false)

  const disabled = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/plans/${planId}/disable?token=admin-token`,
  })
  assert.equal(disabled.statusCode, 200)
  const adminDisabledEvent = await waitForSseEvent(adminEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'plan_disabled' &&
      entry.data.plan_id === planId
  })
  assert.equal(adminDisabledEvent.data.enabled, false)
  assert.equal(parseSseEvents(userEvents).some((entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'plan_disabled' &&
      entry.data.plan_id === planId
  }), false)

  const enabled = await invoke(handler, {
    method: 'POST',
    url: `/api/admin/recharge/plans/${planId}/enable?token=admin-token`,
  })
  assert.equal(enabled.statusCode, 200)
  const userEnabledEvent = await waitForSseEvent(userEvents, (entry) => {
    return entry.event === 'recharge_event' &&
      entry.data.type === 'plan_enabled' &&
      entry.data.plan_id === planId
  })
  assert.equal(userEnabledEvent.data.enabled, true)
  assert.equal(JSON.stringify(userEnabledEvent.data).includes(validPngBase64), false)

  userReq.emit('close')
  adminReq.emit('close')
  store.close()
})

test('only admins can delete tickets and deleted tickets disappear', async () => {
  const { store, handler } = buildHarness()
  const first = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: '待删除工单', category: 'api', priority: 'normal', content: '需要删除' }),
  })
  const second = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=other-token',
    body: JSON.stringify({ title: '保留工单', category: 'billing', priority: 'high', content: '不要删除' }),
  })
  assert.equal(first.statusCode, 201)
  assert.equal(second.statusCode, 201)
  const deletedId = jsonResponse(first).ticket.id
  const keptId = jsonResponse(second).ticket.id

  const userDelete = await invoke(handler, {
    method: 'DELETE',
    url: `/api/tickets/${deletedId}?token=user-token`,
  })
  assert.equal(userDelete.statusCode, 403)

  const adminDelete = await invoke(handler, {
    method: 'DELETE',
    url: `/api/tickets/${deletedId}?token=admin-token`,
  })
  assert.equal(adminDelete.statusCode, 200)
  assert.equal(jsonResponse(adminDelete).deleted, true)

  const adminList = await invoke(handler, { url: '/api/tickets?token=admin-token' })
  assert.equal(jsonResponse(adminList).total, 1)
  assert.equal(jsonResponse(adminList).tickets[0].id, keptId)

  const deletedDetail = await invoke(handler, { url: `/api/tickets/${deletedId}?token=admin-token` })
  assert.equal(deletedDetail.statusCode, 404)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM ticket_messages WHERE ticket_id = ?').get(deletedId).count, 0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM ticket_events WHERE ticket_id = ?').get(deletedId).count, 0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM ticket_message_images WHERE ticket_id = ?').get(deletedId).count, 0)
  store.close()
})

test('ticket messages include image metadata without blob content', () => {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const actor = { id: '1', name: 'alice', email: 'alice@example.com', role: 'user' }
  const created = store.createTicket(actor, {
    title: '图片问题',
    category: 'bug',
    priority: 'normal',
    content: '请看截图',
  })
  const message = created.ticket.messages[0]
  assert.deepEqual(message.images, [])

  store.insertImageRow({
    id: 'image-1',
    ticket_id: created.ticket.id,
    message_id: message.id,
    uploader_role: 'user',
    uploader_id: actor.id,
    original_name: 'screen.png',
    mime_type: 'image/png',
    size_bytes: 4,
    content: Buffer.from('test'),
    created_at: '2026-06-01T00:00:00.000Z',
    expires_at: '2026-06-11T00:00:00.000Z',
  })

  const detail = store.getTicket(created.ticket.id, actor)
  assert.equal(detail.messages[0].images.length, 1)
  assert.deepEqual(detail.messages[0].images[0], {
    id: 'image-1',
    ticket_id: created.ticket.id,
    message_id: message.id,
    uploader_role: 'user',
    uploader_id: actor.id,
    original_name: 'screen.png',
    mime_type: 'image/png',
    size_bytes: 4,
    created_at: '2026-06-01T00:00:00.000Z',
    expires_at: '2026-06-11T00:00:00.000Z',
    expired_at: null,
    expired: false,
    url: `/api/tickets/${created.ticket.id}/images/image-1`,
  })
  assert.equal(Object.hasOwn(detail.messages[0].images[0], 'content'), false)
  store.close()
})

test('reply API accepts image-only and mixed image replies without exposing content', async () => {
  const { store, handler } = buildHarness()
  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: '截图问题', category: 'bug', priority: 'normal', content: '先创建工单' }),
  })
  const ticketId = jsonResponse(created).ticket.id

  const imageOnly = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=user-token`,
    body: JSON.stringify({ images: [imagePayload({ data: `data:image/png;base64,${validPngBase64}` })] }),
  })
  assert.equal(imageOnly.statusCode, 200)
  const imageOnlyMessage = jsonResponse(imageOnly).ticket.messages.at(-1)
  assert.equal(imageOnlyMessage.body, '')
  assert.equal(imageOnlyMessage.images.length, 1)
  assert.match(imageOnlyMessage.images[0].url, new RegExp(`^/api/tickets/${ticketId}/images/`))
  assert.equal(Object.hasOwn(imageOnlyMessage.images[0], 'content'), false)

  const mixed = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=admin-token`,
    body: JSON.stringify({ body: '请看这张图', images: [imagePayload({ name: 'admin.png' })] }),
  })
  assert.equal(mixed.statusCode, 200)
  const mixedMessage = jsonResponse(mixed).ticket.messages.at(-1)
  assert.equal(mixedMessage.body, '请看这张图')
  assert.equal(mixedMessage.images.length, 1)
  store.close()
})

test('reply API rejects empty and invalid image payloads', async () => {
  const { store, handler } = buildHarness()
  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: '校验图片', category: 'bug', priority: 'normal', content: '创建' }),
  })
  const ticketId = jsonResponse(created).ticket.id

  const emptyReply = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=user-token`,
    body: JSON.stringify({ body: '' }),
  })
  assert.equal(emptyReply.statusCode, 400)
  assert.equal(jsonResponse(emptyReply).error, '请填写回复内容或上传图片')

  const tooManyImages = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=user-token`,
    body: JSON.stringify({ images: Array.from({ length: 6 }, () => imagePayload()) }),
  })
  assert.equal(tooManyImages.statusCode, 400)
  assert.equal(jsonResponse(tooManyImages).error, '最多只能上传 5 张图片')

  const malformedBase64 = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=user-token`,
    body: JSON.stringify({ images: [imagePayload({ data: 'not base64!' })] }),
  })
  assert.equal(malformedBase64.statusCode, 400)
  assert.equal(jsonResponse(malformedBase64).error, '图片 base64 格式无效')

  const mimeMismatch = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=user-token`,
    body: JSON.stringify({ images: [imagePayload({ type: 'image/jpeg' })] }),
  })
  assert.equal(mimeMismatch.statusCode, 400)
  assert.equal(jsonResponse(mimeMismatch).error, '图片 MIME 类型不匹配')

  const unsupportedMime = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=user-token`,
    body: JSON.stringify({ images: [imagePayload({ type: 'image/svg+xml' })] }),
  })
  assert.equal(unsupportedMime.statusCode, 400)
  assert.equal(jsonResponse(unsupportedMime).error, '图片类型不支持')

  store.close()
})

test('reply API rejects decoded images over 10 MiB', async () => {
  const { store, handler } = buildHarness()
  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: '大图', category: 'bug', priority: 'normal', content: '创建' }),
  })
  const ticketId = jsonResponse(created).ticket.id
  const largePng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc((10 * 1024 * 1024) + 1),
  ]).toString('base64')

  const response = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=user-token`,
    body: JSON.stringify({ images: [imagePayload({ data: largePng })] }),
  })
  assert.equal(response.statusCode, 400)
  assert.equal(jsonResponse(response).error, '单张图片不能超过 10 MiB')
  store.close()
})

test('authenticated image route serves owners and admins while hiding inaccessible content', async () => {
  const { store, handler } = buildHarness()
  const created = await invoke(handler, {
    method: 'POST',
    url: '/api/tickets?token=user-token',
    body: JSON.stringify({ title: '读取图片', category: 'bug', priority: 'normal', content: '创建' }),
  })
  const ticketId = jsonResponse(created).ticket.id
  const reply = await invoke(handler, {
    method: 'POST',
    url: `/api/tickets/${ticketId}/messages?token=user-token`,
    body: JSON.stringify({ images: [imagePayload()] }),
  })
  const image = jsonResponse(reply).ticket.messages.at(-1).images[0]

  const ownerFetch = await invoke(handler, { url: `${image.url}?token=user-token` })
  assert.equal(ownerFetch.statusCode, 200)
  assert.equal(ownerFetch.headers['Content-Type'], 'image/png')
  assert.deepEqual(Buffer.from(ownerFetch.body).subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

  const adminFetch = await invoke(handler, { url: `${image.url}?token=admin-token` })
  assert.equal(adminFetch.statusCode, 200)
  assert.equal(adminFetch.headers['Content-Type'], 'image/png')

  const otherFetch = await invoke(handler, { url: `${image.url}?token=other-token` })
  assert.equal(otherFetch.statusCode, 404)

  const missingFetch = await invoke(handler, { url: `/api/tickets/${ticketId}/images/missing?token=user-token` })
  assert.equal(missingFetch.statusCode, 404)

  store.db.prepare(`
    UPDATE ticket_message_images SET content = NULL, expired_at = ? WHERE id = ?
  `).run('2026-06-11T00:00:00.000Z', image.id)
  const expiredFetch = await invoke(handler, { url: `${image.url}?token=user-token` })
  assert.equal(expiredFetch.statusCode, 410)
  assert.deepEqual(jsonResponse(expiredFetch), { error: '图片已过期', expired: true })
  store.close()
})

test('cleanupExpiredImages clears blob content and keeps metadata', () => {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const actor = { id: '1', name: 'alice', email: 'alice@example.com', role: 'user' }
  const created = store.createTicket(actor, {
    title: '过期图片',
    category: 'bug',
    priority: 'normal',
    content: '旧截图',
  })
  const message = created.ticket.messages[0]
  store.insertImageRow({
    id: 'expired-image',
    ticket_id: created.ticket.id,
    message_id: message.id,
    uploader_role: 'user',
    uploader_id: actor.id,
    original_name: 'old.png',
    mime_type: 'image/png',
    size_bytes: 4,
    content: Buffer.from('test'),
    created_at: '2026-06-01T00:00:00.000Z',
    expires_at: '2026-06-05T00:00:00.000Z',
  })
  store.insertImageRow({
    id: 'metadata-only-image',
    ticket_id: created.ticket.id,
    message_id: message.id,
    uploader_role: 'user',
    uploader_id: actor.id,
    original_name: 'metadata-only.png',
    mime_type: 'image/png',
    size_bytes: 4,
    content: null,
    created_at: '2026-06-01T00:00:00.000Z',
    expires_at: '2026-06-05T00:00:00.000Z',
  })

  const result = store.cleanupExpiredImages(new Date('2026-06-11T00:00:00.000Z'))
  assert.equal(result.changes, 1)
  const row = store.db.prepare('SELECT content, expired_at FROM ticket_message_images WHERE id = ?').get('expired-image')
  assert.equal(row.content, null)
  assert.equal(row.expired_at, '2026-06-11T00:00:00.000Z')
  const metadataOnly = store.db.prepare('SELECT content, expired_at FROM ticket_message_images WHERE id = ?').get('metadata-only-image')
  assert.equal(metadataOnly.content, null)
  assert.equal(metadataOnly.expired_at, null)

  const detail = store.getTicket(created.ticket.id, actor)
  const expiredImage = detail.messages[0].images.find((image) => image.id === 'expired-image')
  const metadataOnlyImage = detail.messages[0].images.find((image) => image.id === 'metadata-only-image')
  assert.equal(expiredImage.expired, true)
  assert.equal(expiredImage.expired_at, '2026-06-11T00:00:00.000Z')
  assert.equal(metadataOnlyImage.expired, false)
  assert.equal(metadataOnlyImage.expired_at, null)
  store.close()
})

test('ticket deletion cascades image rows', () => {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const actor = { id: '1', name: 'alice', email: 'alice@example.com', role: 'user' }
  const admin = { id: '9', name: 'root', email: 'root@example.com', role: 'admin' }
  const created = store.createTicket(actor, {
    title: '删除图片',
    category: 'bug',
    priority: 'normal',
    content: '删除时清理图片',
  })
  const message = created.ticket.messages[0]
  store.insertImageRow({
    id: 'delete-image',
    ticket_id: created.ticket.id,
    message_id: message.id,
    uploader_role: 'user',
    uploader_id: actor.id,
    original_name: 'delete.png',
    mime_type: 'image/png',
    size_bytes: 4,
    content: Buffer.from('test'),
    created_at: '2026-06-01T00:00:00.000Z',
    expires_at: '2026-06-11T00:00:00.000Z',
  })

  const deleted = store.deleteTicket(created.ticket.id, admin)
  assert.equal(deleted.deleted, true)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM ticket_message_images WHERE ticket_id = ?').get(created.ticket.id).count, 0)
  store.close()
})

test('imports legacy tickets.json into an empty sqlite database', () => {
  const legacyPath = tempPath('tickets.json')
  writeFileSync(legacyPath, JSON.stringify({
    tickets: [{
      id: 'legacy-1',
      user_id: '42',
      title: '旧工单',
      category: 'general',
      priority: 'normal',
      status: 'open',
      created_at: '2026-06-01T00:00:00.000Z',
      updated_at: '2026-06-01T00:00:00.000Z',
      messages: [{ id: 'msg-1', author: 'user', author_id: '42', content: '旧消息', created_at: '2026-06-01T00:00:00.000Z' }],
    }],
  }))
  const store = new TicketStore(tempPath('tickets.sqlite'), { legacyJsonPath: legacyPath })
  const list = store.listTickets({ id: '42', role: 'user' })
  assert.equal(list.total, 1)
  assert.equal(list.tickets[0].id, 'legacy-1')
  assert.equal(store.getTicket('legacy-1', { id: '42', role: 'user' }).messages[0].body, '旧消息')
  assert.deepEqual(store.getTicket('legacy-1', { id: '42', role: 'user' }).messages[0].images, [])
  store.close()
})

test('recharge store fixed plan lifecycle persists stable snapshots and redeem code', () => {
  const dbPath = tempPath('tickets.sqlite')
  const admin = { id: '9', name: 'root', email: 'root@example.com', role: 'admin' }
  const user = { id: '1', name: 'alice', email: 'alice@example.com', role: 'user' }
  const proof = {
    original_name: 'proof.png',
    mime_type: 'image/png',
    content: Buffer.from(validPngBase64, 'base64'),
  }

  let store = new TicketStore(dbPath)
  const createdPlan = store.createRechargePlan(admin, {
    title: '50 元充值',
    amount: 50,
    currency: 'CNY',
    instructions: '扫码付款后上传截图',
    qr_image: proof,
    enabled: true,
    sort_order: 10,
  })
  assert.equal(createdPlan.plan.amount, 50)
  assert.equal(Object.hasOwn(createdPlan.plan.qr_image, 'content'), false)

  const order = store.createRechargeOrder(user, createdPlan.plan.id).order
  assert.equal(order.status, 'awaiting_proof')
  assert.equal(order.amount, 50)
  assert.equal(order.currency, 'CNY')
  assert.equal(order.plan_title, '50 元充值')
  assert.equal(order.redeem_code, `ticket_recharge_${order.id}`)

  store.updateRechargePlan(admin, createdPlan.plan.id, {
    title: '100 元充值',
    amount: 100,
    currency: 'USD',
  })
  const unchanged = store.getRechargeOrder(user, order.id).order
  assert.equal(unchanged.amount, 50)
  assert.equal(unchanged.currency, 'CNY')
  assert.equal(unchanged.plan_title, '50 元充值')

  const submitted = store.attachRechargeProof(user, order.id, {
    proof,
  }).order
  assert.equal(submitted.status, 'submitted')
  assert.equal(submitted.payment_reference, `AUTO-${order.id}`)
  assert.equal(Object.hasOwn(submitted.proof_image, 'content'), false)

  assert.equal(store.markRechargeApproved(admin, order.id, '确认到账').order.status, 'approved')
  const crediting = store.markRechargeCrediting(admin, order.id, { idempotency_key: 'idem-1' }).order
  assert.equal(crediting.status, 'crediting')
  assert.equal(crediting.credit_attempt_count, 1)
  assert.equal(crediting.redeem_code, order.redeem_code)
  const credited = store.markRechargeCreditSuccess(admin, order.id, { sub2api_redeem_id: 'redeem-1', result: { ok: true } }).order
  assert.equal(credited.status, 'credited')
  assert.equal(credited.sub2api_redeem_id, 'redeem-1')
  store.close()

  store = new TicketStore(dbPath)
  const persisted = store.getRechargeOrder(user, order.id).order
  assert.equal(persisted.status, 'credited')
  assert.equal(persisted.amount, 50)
  assert.equal(persisted.currency, 'CNY')
  assert.equal(persisted.plan_title, '50 元充值')
  assert.equal(persisted.redeem_code, order.redeem_code)
  assert.equal(persisted.events.some((event) => event.event_type === 'credit_success'), true)
  store.close()
})

test('recharge plan store preserves historical orders when plans are edited disabled or deleted', () => {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const admin = { id: '9', name: 'root', email: 'root@example.com', role: 'admin' }
  const user = { id: '1', name: 'alice', email: 'alice@example.com', role: 'user' }
  const plan = store.createRechargePlan(admin, {
    title: '固定 20',
    amount: 20,
    currency: 'CNY',
    enabled: true,
    sort_order: 10,
    qr_image: { original_name: 'qr.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  }).plan

  const order = store.createRechargeOrder(user, plan.id).order
  store.setRechargePlanEnabled(admin, plan.id, false)
  assert.equal(store.listRechargePlans({ actor: user }).plans.length, 0)
  assert.equal(store.listRechargePlans({ actor: admin, includeDisabled: true }).plans[0].enabled, false)

  const deletedWithOrders = store.deleteRechargePlan(admin, plan.id)
  assert.equal(deletedWithOrders.deleted, false)
  assert.equal(deletedWithOrders.plan.enabled, false)
  assert.equal(store.getRechargeOrder(user, order.id).order.plan_title, '固定 20')

  const unused = store.createRechargePlan(admin, {
    title: '未使用',
    amount: 30,
    currency: 'CNY',
    enabled: true,
    sort_order: 20,
    qr_image: { original_name: 'qr.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  }).plan
  assert.deepEqual(store.deleteRechargePlan(admin, unused.id), { deleted: true, id: unused.id })
  store.close()
})

test('recharge proof store enforces owner visibility and admin-only mutations', () => {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const admin = { id: '9', name: 'root', email: 'root@example.com', role: 'admin' }
  const user = { id: '1', name: 'alice', email: 'alice@example.com', role: 'user' }
  const other = { id: '2', name: 'bob', email: 'bob@example.com', role: 'user' }
  const plan = store.createRechargePlan(admin, {
    title: '固定 60',
    amount: 60,
    currency: 'CNY',
    enabled: true,
    sort_order: 10,
    qr_image: { original_name: 'qr.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  }).plan
  const order = store.createRechargeOrder(user, plan.id).order

  assert.equal(store.listRechargeOrders(user).total, 1)
  assert.equal(store.listRechargeOrders(other).total, 0)
  assert.equal(store.getRechargeOrder(other, order.id).status, 404)
  assert.equal(store.attachRechargeProof(other, order.id, {
    payment_reference: 'pay-other',
    proof: { original_name: 'proof.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  }).status, 404)
  assert.equal(store.markRechargeApproved(user, order.id, 'bad').status, 403)
  assert.equal(store.rejectRechargeOrder(user, order.id, 'bad').status, 403)
  assert.equal(store.listRechargeOrders(admin).total, 1)
  assert.equal(store.getRechargeProofImage(other, order.id).status, 404)
  store.attachRechargeProof(user, order.id, {
    payment_reference: 'pay-002',
    proof: { original_name: 'proof.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  })
  assert.equal(store.getRechargeProofImage(admin, order.id).mime_type, 'image/png')
  assert.equal(store.getRechargeProofImage(user, order.id).mime_type, 'image/png')
  assert.equal(store.getRechargeProofImage(other, order.id).status, 404)
  store.close()
})

test('recharge store credit failures preserve redeem code and remain retryable', () => {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const admin = { id: '9', name: 'root', email: 'root@example.com', role: 'admin' }
  const user = { id: '1', name: 'alice', email: 'alice@example.com', role: 'user' }
  const plan = store.createRechargePlan(admin, {
    title: '固定 80',
    amount: 80,
    currency: 'CNY',
    enabled: true,
    sort_order: 10,
    qr_image: { original_name: 'qr.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  }).plan
  const order = store.createRechargeOrder(user, plan.id).order
  const code = order.redeem_code
  store.attachRechargeProof(user, order.id, {
    payment_reference: 'pay-003',
    proof: { original_name: 'proof.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  })
  store.markRechargeApproved(admin, order.id, 'ok')
  store.markRechargeCrediting(admin, order.id, { idempotency_key: 'idem-first' })
  const failed = store.markRechargeCreditFailure(admin, order.id, { error: 'upstream 500' }).order
  assert.equal(failed.status, 'credit_failed')
  assert.equal(failed.redeem_code, code)
  assert.equal(failed.retry_eligible, true)
  assert.equal(failed.credit_attempt_count, 1)

  const retry = store.markRechargeCrediting(admin, order.id, { idempotency_key: 'idem-second' }).order
  assert.equal(retry.status, 'crediting')
  assert.equal(retry.redeem_code, code)
  assert.equal(retry.credit_attempt_count, 2)
  store.close()
})

test('recharge store rejects malformed input and invalid transitions', () => {
  const store = new TicketStore(tempPath('tickets.sqlite'))
  const admin = { id: '9', name: 'root', email: 'root@example.com', role: 'admin' }
  const user = { id: '1', name: 'alice', email: 'alice@example.com', role: 'user' }

  assert.equal(store.createRechargePlan(user, {
    title: 'bad',
    amount: 10,
    currency: 'CNY',
    qr_image: { original_name: 'qr.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  }).status, 403)
  assert.equal(store.createRechargePlan(admin, {
    title: 'bad',
    amount: 0,
    currency: 'CNY',
    qr_image: { original_name: 'qr.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  }).status, 400)
  assert.equal(store.createRechargePlan(admin, {
    title: 'bad',
    amount: 10,
    currency: 'CNY',
    qr_image: { original_name: 'qr.png', mime_type: 'image/png', content: null },
  }).status, 400)

  const plan = store.createRechargePlan(admin, {
    title: '固定 90',
    amount: 90,
    currency: 'CNY',
    enabled: true,
    sort_order: 10,
    qr_image: { original_name: 'qr.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  }).plan
  const order = store.createRechargeOrder(user, plan.id).order
  assert.equal(store.markRechargeApproved(admin, order.id, 'too early').status, 400)
  assert.equal(store.attachRechargeProof(user, order.id, {
    proof: { original_name: 'proof.txt', mime_type: 'text/plain', content: Buffer.from('bad') },
  }).status, 400)
  store.attachRechargeProof(user, order.id, {
    payment_reference: 'pay-004',
    proof: { original_name: 'proof.txt', mime_type: 'text/plain', content: Buffer.from('bad') },
  })
  assert.equal(store.getRechargeOrder(user, order.id).order.status, 'awaiting_proof')
  store.attachRechargeProof(user, order.id, {
    payment_reference: 'pay-004',
    proof: { original_name: 'proof.png', mime_type: 'image/png', content: Buffer.from(validPngBase64, 'base64') },
  })
  store.markRechargeApproved(admin, order.id, 'ok')
  store.markRechargeCrediting(admin, order.id, { idempotency_key: 'idem-ok' })
  store.markRechargeCreditSuccess(admin, order.id, { result: { ok: true } })
  assert.equal(store.markRechargeApproved(admin, order.id, 'again').status, 400)
  assert.equal(store.markRechargeCreditSuccess(admin, order.id, { result: { ok: true } }).status, 400)
  store.close()
})
