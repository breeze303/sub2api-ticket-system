import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const STATUSES = new Set(['open', 'answered', 'closed'])
const PRIORITIES = new Set(['low', 'normal', 'high'])
const CATEGORIES = new Set(['account', 'billing', 'api', 'bug', 'general'])
const RECHARGE_STATUSES = new Set([
  'awaiting_proof',
  'submitted',
  'approved',
  'crediting',
  'credited',
  'rejected',
  'credit_failed',
  'cancelled',
  'expired',
])
const RECHARGE_REVENUE_STATUSES = [
  'awaiting_proof',
  'submitted',
  'approved',
  'crediting',
  'credited',
  'credit_failed',
  'rejected',
  'cancelled',
  'expired',
]
const RECHARGE_REVENUE_TIMESTAMP_FIELDS = {
  awaiting_proof: 'updated_at',
  submitted: 'submitted_at',
  approved: 'approved_at',
  crediting: 'crediting_at',
  credited: 'credited_at',
  credit_failed: 'updated_at',
  rejected: 'rejected_at',
  cancelled: 'cancelled_at',
  expired: 'expired_at',
}
const RECHARGE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_REDEEM_CODE_LENGTH = 128

export function nowISO() {
  return new Date().toISOString()
}

export function shortID() {
  return randomUUID().slice(0, 8)
}

function cleanString(value) {
  return String(value ?? '').trim()
}

function normalizeCategory(value) {
  const category = cleanString(value) || 'general'
  return CATEGORIES.has(category) ? category : 'general'
}

function normalizePriority(value) {
  const priority = cleanString(value) || 'normal'
  return PRIORITIES.has(priority) ? priority : 'normal'
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}

function rowToTicket(row) {
  if (!row) return null
  return {
    id: row.id,
    user_id: row.user_id,
    user_name: row.user_name || '',
    user_email: row.user_email || '',
    title: row.title,
    category: row.category,
    priority: row.priority,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    closed_at: row.closed_at || null,
    last_reply_at: row.last_reply_at || null,
    message_count: Number(row.message_count || 0),
  }
}

function rowToMessage(row) {
  return {
    id: row.id,
    ticket_id: row.ticket_id,
    author_role: row.author_role,
    author_id: row.author_id,
    author_name: row.author_name || '',
    body: row.body,
    created_at: row.created_at,
    images: [],
  }
}

function rowToImage(row) {
  const expired = Boolean(row.expired_at)
  return {
    id: row.id,
    ticket_id: row.ticket_id,
    message_id: row.message_id,
    uploader_role: row.uploader_role,
    uploader_id: row.uploader_id,
    original_name: row.original_name || '',
    mime_type: row.mime_type,
    size_bytes: Number(row.size_bytes || 0),
    created_at: row.created_at,
    expires_at: row.expires_at,
    expired_at: row.expired_at || null,
    expired,
    url: `/api/tickets/${row.ticket_id}/images/${row.id}`,
  }
}

function rowToRechargePlan(row) {
  if (!row) return null
  const paymentAmount = row.payment_amount ?? row.amount
  const paymentCurrency = row.payment_currency || row.currency
  const creditAmount = row.credit_amount ?? row.amount
  const creditCurrency = row.credit_currency || row.currency
  return {
    id: row.id,
    title: row.title,
    payment_amount: Number(paymentAmount),
    payment_currency: paymentCurrency,
    credit_amount: Number(creditAmount),
    credit_currency: creditCurrency,
    amount: Number(paymentAmount),
    currency: paymentCurrency,
    instructions: row.instructions || '',
    qr_image: {
      original_name: row.qr_original_name || '',
      mime_type: row.qr_mime_type,
      size_bytes: Number(row.qr_size_bytes || 0),
      url: `/api/admin/recharge/plans/${row.id}/qr`,
    },
    enabled: Boolean(row.enabled),
    sort_order: Number(row.sort_order || 0),
    created_by_role: row.created_by_role,
    created_by_id: row.created_by_id,
    created_by_name: row.created_by_name || '',
    updated_by_role: row.updated_by_role,
    updated_by_id: row.updated_by_id,
    updated_by_name: row.updated_by_name || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
    disabled_at: row.disabled_at || null,
  }
}

function rowToRechargeProofImage(row) {
  if (!row || !row.proof_image_id) return null
  return {
    id: row.proof_image_id,
    order_id: row.id,
    uploader_role: row.proof_uploader_role,
    uploader_id: row.proof_uploader_id,
    original_name: row.proof_original_name || '',
    mime_type: row.proof_mime_type,
    size_bytes: Number(row.proof_size_bytes || 0),
    created_at: row.proof_created_at,
    url: `/api/recharge/orders/${row.id}/proof`,
  }
}

function rowToRechargeOrder(row) {
  if (!row) return null
  const paymentAmount = row.payment_amount ?? row.amount
  const paymentCurrency = row.payment_currency || row.currency
  const creditAmount = row.credit_amount ?? row.amount
  const creditCurrency = row.credit_currency || row.currency
  const order = {
    id: row.id,
    plan_id: row.plan_id,
    user_id: row.user_id,
    user_name: row.user_name || '',
    user_email: row.user_email || '',
    payment_amount: Number(paymentAmount),
    payment_currency: paymentCurrency,
    credit_amount: Number(creditAmount),
    credit_currency: creditCurrency,
    amount: Number(paymentAmount),
    currency: paymentCurrency,
    plan_title: row.plan_title,
    status: row.status,
    payment_reference: row.payment_reference || '',
    proof_image: rowToRechargeProofImage(row),
    admin_note: row.admin_note || '',
    reject_reason: row.reject_reason || '',
    redeem_code: row.redeem_code,
    idempotency_key: row.idempotency_key || '',
    sub2api_redeem_id: row.sub2api_redeem_id || '',
    sub2api_result: row.sub2api_result_json ? JSON.parse(row.sub2api_result_json) : null,
    sub2api_error: row.sub2api_error || '',
    credit_attempt_count: Number(row.credit_attempt_count || 0),
    retry_eligible: row.status === 'credit_failed',
    created_at: row.created_at,
    updated_at: row.updated_at,
    submitted_at: row.submitted_at || null,
    approved_at: row.approved_at || null,
    crediting_at: row.crediting_at || null,
    credited_at: row.credited_at || null,
    rejected_at: row.rejected_at || null,
    cancelled_at: row.cancelled_at || null,
    expired_at: row.expired_at || null,
  }
  return order
}

function imageExpiresAt(createdAt) {
  const expiresAt = new Date(createdAt)
  expiresAt.setUTCDate(expiresAt.getUTCDate() + 10)
  return expiresAt.toISOString()
}

function rowToEvent(row) {
  return {
    id: row.id,
    ticket_id: row.ticket_id,
    actor_role: row.actor_role,
    actor_id: row.actor_id,
    actor_name: row.actor_name || '',
    event_type: row.event_type,
    from_status: row.from_status || null,
    to_status: row.to_status || null,
    note: row.note || '',
    created_at: row.created_at,
  }
}

function rowToRechargeEvent(row) {
  return {
    id: row.id,
    order_id: row.order_id || null,
    plan_id: row.plan_id || null,
    actor_role: row.actor_role,
    actor_id: row.actor_id,
    actor_name: row.actor_name || '',
    event_type: row.event_type,
    from_status: row.from_status || null,
    to_status: row.to_status || null,
    note: row.note || '',
    created_at: row.created_at,
  }
}

export function validateTicketInput(input) {
  const title = cleanString(input.title)
  const content = cleanString(input.content)
  if (!title) return { error: '请填写工单标题' }
  if (!content) return { error: '请填写问题描述' }
  if (title.length > 120) return { error: '标题不能超过 120 个字符' }
  if (content.length > 5000) return { error: '问题描述不能超过 5000 个字符' }
  return {
    title,
    content,
    category: normalizeCategory(input.category),
    priority: normalizePriority(input.priority),
  }
}

function requireAdmin(actor) {
  if (actor?.role !== 'admin') return { error: '只有管理员可以操作充值数据', status: 403 }
  return null
}

function normalizeRechargeAmount(value) {
  const amount = Number(value)
  if (!Number.isFinite(amount) || amount <= 0) return null
  return amount
}

function normalizeRechargeCurrency(value) {
  return cleanString(value).toUpperCase()
}

function parseRechargeMoneyPair(input, amountField, currencyField, amountLabel, currencyLabel) {
  const amount = normalizeRechargeAmount(input[amountField])
  if (amount === null) return { error: `${amountLabel}必须大于 0` }
  const currency = normalizeRechargeCurrency(input[currencyField])
  if (!currency) return { error: `请填写${currencyLabel}` }
  if (currency.length > 12) return { error: `${currencyLabel}不能超过 12 个字符` }
  return { amount, currency }
}

function normalizeRechargeSortOrder(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^-?\d+$/.test(trimmed)) return null
  return Number(trimmed)
}

function validateRechargePlanInput(input, partial = false) {
  input ||= {}
  const out = {}
  if (!partial || Object.hasOwn(input, 'title')) {
    const title = cleanString(input.title)
    if (!title) return { error: '请填写充值方案名称' }
    if (title.length > 80) return { error: '充值方案名称不能超过 80 个字符' }
    out.title = title
  }
  const splitFields = ['payment_amount', 'payment_currency', 'credit_amount', 'credit_currency']
  const hasLegacyMoney = Object.hasOwn(input, 'amount') || Object.hasOwn(input, 'currency')
  const presentSplitFields = splitFields.filter((field) => Object.hasOwn(input, field))
  if (hasLegacyMoney && presentSplitFields.length > 0) return { error: '不能同时提交旧版金额字段和拆分金额字段' }
  if (!partial && !hasLegacyMoney && presentSplitFields.length === 0) return { error: '请填写充值金额和币种' }
  if (presentSplitFields.length > 0 && presentSplitFields.length !== splitFields.length) return { error: '拆分金额字段必须同时提交' }
  if (presentSplitFields.length === splitFields.length) {
    const payment = parseRechargeMoneyPair(input, 'payment_amount', 'payment_currency', '付款金额', '付款币种')
    if (payment.error) return payment
    const credit = parseRechargeMoneyPair(input, 'credit_amount', 'credit_currency', '发放金额', '发放币种')
    if (credit.error) return credit
    out.amount = payment.amount
    out.currency = payment.currency
    out.payment_amount = payment.amount
    out.payment_currency = payment.currency
    out.credit_amount = credit.amount
    out.credit_currency = credit.currency
  } else if (hasLegacyMoney) {
    if (Object.hasOwn(input, 'amount')) {
      const amount = normalizeRechargeAmount(input.amount)
      if (amount === null) return { error: '充值金额必须大于 0' }
      out.amount = amount
      out.payment_amount = amount
      out.credit_amount = amount
    } else if (!partial) {
      return { error: '充值金额必须大于 0' }
    }
    if (Object.hasOwn(input, 'currency')) {
      const currency = normalizeRechargeCurrency(input.currency)
      if (!currency) return { error: '请填写充值币种' }
      if (currency.length > 12) return { error: '充值币种不能超过 12 个字符' }
      out.currency = currency
      out.payment_currency = currency
      out.credit_currency = currency
    } else if (!partial) {
      return { error: '请填写充值币种' }
    }
  }
  if (!partial || Object.hasOwn(input, 'instructions')) {
    const instructions = cleanString(input.instructions)
    if (instructions.length > 2000) return { error: '充值说明不能超过 2000 个字符' }
    out.instructions = instructions
  }
  if (!partial && !Object.hasOwn(input, 'enabled')) return { error: '请选择充值方案是否启用' }
  if (Object.hasOwn(input, 'enabled')) {
    if (typeof input.enabled !== 'boolean') return { error: '请选择充值方案是否启用' }
    out.enabled = input.enabled ? 1 : 0
  }
  if (!partial && !Object.hasOwn(input, 'sort_order')) return { error: '请填写充值方案排序' }
  if (Object.hasOwn(input, 'sort_order')) {
    const sortOrder = normalizeRechargeSortOrder(input.sort_order)
    if (sortOrder === null) return { error: '充值方案排序必须是整数' }
    out.sort_order = sortOrder
  }
  if (!partial || Object.hasOwn(input, 'qr_image')) {
    const image = validateRechargeImage(input.qr_image, '二维码图片')
    if (image.error) return image
    out.qr_image = image
  }
  return out
}

function validateRechargeImage(image, label) {
  if (!image || !Buffer.isBuffer(image.content) || image.content.length === 0) {
    return { error: `请上传${label}` }
  }
  const mimeType = cleanString(image.mime_type || image.type).toLowerCase()
  if (!RECHARGE_IMAGE_TYPES.has(mimeType)) return { error: `${label}类型不支持` }
  return {
    original_name: cleanString(image.original_name || image.name),
    mime_type: mimeType,
    size_bytes: image.content.length,
    content: image.content,
  }
}

function normalizeRedeemCode(orderId) {
  const suffix = cleanString(orderId).toLowerCase().replace(/[^a-z0-9_-]/g, '_')
  return `ticket_recharge_${suffix}`.slice(0, MAX_REDEEM_CODE_LENGTH)
}

function jsonString(value) {
  if (value === undefined || value === null) return null
  return JSON.stringify(value)
}

function normalizeRevenueCurrencyFilter(value) {
  const currency = cleanString(value).toUpperCase()
  return currency || null
}

function moneyToCents(value) {
  return Math.round(Number(value) * 100)
}

function centsToMoney(value) {
  return Number((value / 100).toFixed(2))
}

function roundMoney(value) {
  return Number(Number(value).toFixed(2))
}

function maskRevenueUserId(userId) {
  const digest = createHash('sha256').update(String(userId)).digest('hex').slice(0, 8)
  return `user_${digest}`
}

function pipelineTimestampForOrder(row) {
  const field = RECHARGE_REVENUE_TIMESTAMP_FIELDS[row.status]
  const timestamp = field ? cleanString(row[field]) : ''
  return timestamp || cleanString(row.updated_at)
}

function revenueRangeClause(status, field) {
  return `(status = ? AND COALESCE(${field}, updated_at) >= ? AND COALESCE(${field}, updated_at) < ?)`
}

export class TicketStore {
  constructor(dbPath, options = {}) {
    this.dbPath = dbPath
    this.legacyJsonPath = options.legacyJsonPath || null
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA foreign_keys = ON')
    this.migrate()
    this.importLegacyJSONIfEmpty()
    this.cleanupExpiredImages()
  }

  close() {
    this.db.close()
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        user_name TEXT,
        user_email TEXT,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        priority TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'closed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT,
        last_reply_at TEXT
      );

      CREATE TABLE IF NOT EXISTS ticket_messages (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        author_role TEXT NOT NULL CHECK (author_role IN ('user', 'admin')),
        author_id TEXT NOT NULL,
        author_name TEXT,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ticket_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        actor_role TEXT NOT NULL CHECK (actor_role IN ('user', 'admin', 'system')),
        actor_id TEXT NOT NULL,
        actor_name TEXT,
        event_type TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ticket_message_images (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES ticket_messages(id) ON DELETE CASCADE,
        uploader_role TEXT NOT NULL,
        uploader_id TEXT NOT NULL,
        original_name TEXT,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        content BLOB,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        expired_at TEXT
      );

      CREATE TABLE IF NOT EXISTS recharge_plans (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        amount REAL NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL,
        payment_amount REAL,
        payment_currency TEXT,
        credit_amount REAL,
        credit_currency TEXT,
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

      CREATE TABLE IF NOT EXISTS recharge_orders (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES recharge_plans(id) ON DELETE RESTRICT,
        user_id TEXT NOT NULL,
        user_name TEXT,
        user_email TEXT,
        amount REAL NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL,
        payment_amount REAL,
        payment_currency TEXT,
        credit_amount REAL,
        credit_currency TEXT,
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

      CREATE TABLE IF NOT EXISTS recharge_proof_images (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES recharge_orders(id) ON DELETE CASCADE,
        uploader_role TEXT NOT NULL,
        uploader_id TEXT NOT NULL,
        original_name TEXT,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        content BLOB NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recharge_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT REFERENCES recharge_orders(id) ON DELETE CASCADE,
        plan_id TEXT REFERENCES recharge_plans(id) ON DELETE CASCADE,
        actor_role TEXT NOT NULL CHECK (actor_role IN ('user', 'admin', 'system')),
        actor_id TEXT NOT NULL,
        actor_name TEXT,
        event_type TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tickets_user_updated ON tickets(user_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tickets_status_updated ON tickets(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_ticket_time ON ticket_messages(ticket_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_events_ticket_time ON ticket_events(ticket_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_images_ticket_message ON ticket_message_images(ticket_id, message_id);
      CREATE INDEX IF NOT EXISTS idx_images_expires_at ON ticket_message_images(expires_at);
      CREATE INDEX IF NOT EXISTS idx_recharge_plans_enabled_sort ON recharge_plans(enabled, sort_order ASC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_recharge_orders_user_updated ON recharge_orders(user_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_recharge_orders_status_updated ON recharge_orders(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_recharge_orders_status_credited_currency ON recharge_orders(status, credited_at, currency);
      CREATE INDEX IF NOT EXISTS idx_recharge_orders_plan_id ON recharge_orders(plan_id);
      CREATE INDEX IF NOT EXISTS idx_recharge_proof_images_order ON recharge_proof_images(order_id);
      CREATE INDEX IF NOT EXISTS idx_recharge_events_order_time ON recharge_events(order_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_recharge_events_plan_time ON recharge_events(plan_id, created_at ASC);
    `)
    this.ensureColumn('recharge_plans', 'payment_amount', 'REAL')
    this.ensureColumn('recharge_plans', 'payment_currency', 'TEXT')
    this.ensureColumn('recharge_plans', 'credit_amount', 'REAL')
    this.ensureColumn('recharge_plans', 'credit_currency', 'TEXT')
    this.ensureColumn('recharge_orders', 'payment_amount', 'REAL')
    this.ensureColumn('recharge_orders', 'payment_currency', 'TEXT')
    this.ensureColumn('recharge_orders', 'credit_amount', 'REAL')
    this.ensureColumn('recharge_orders', 'credit_currency', 'TEXT')
    this.db.exec(`
      UPDATE recharge_plans
      SET payment_amount = COALESCE(payment_amount, amount),
        payment_currency = COALESCE(payment_currency, currency),
        credit_amount = COALESCE(credit_amount, amount),
        credit_currency = COALESCE(credit_currency, currency)
      WHERE payment_amount IS NULL
        OR payment_currency IS NULL
        OR credit_amount IS NULL
        OR credit_currency IS NULL;

      UPDATE recharge_orders
      SET payment_amount = COALESCE(payment_amount, amount),
        payment_currency = COALESCE(payment_currency, currency),
        credit_amount = COALESCE(credit_amount, amount),
        credit_currency = COALESCE(credit_currency, currency)
      WHERE payment_amount IS NULL
        OR payment_currency IS NULL
        OR credit_amount IS NULL
        OR credit_currency IS NULL;
    `)
  }

  ensureColumn(table, column, definition) {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all()
    if (columns.some((current) => current.name === column)) return
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }

  importLegacyJSONIfEmpty() {
    if (!this.legacyJsonPath || !existsSync(this.legacyJsonPath)) return
    const count = this.db.prepare('SELECT COUNT(*) AS count FROM tickets').get().count
    if (count > 0) return

    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.legacyJsonPath, 'utf8'))
    } catch {
      return
    }
    const legacyTickets = Array.isArray(parsed.tickets) ? parsed.tickets : []
    if (legacyTickets.length === 0) return

    this.transaction(() => {
      for (const legacy of legacyTickets) {
        const createdAt = cleanString(legacy.created_at) || nowISO()
        const updatedAt = cleanString(legacy.updated_at) || createdAt
        const status = STATUSES.has(legacy.status) ? legacy.status : 'open'
        const ticket = {
          id: cleanString(legacy.id) || shortID(),
          user_id: cleanString(legacy.user_id) || 'unknown',
          user_name: '',
          user_email: '',
          title: cleanString(legacy.title) || '未命名工单',
          category: normalizeCategory(legacy.category),
          priority: normalizePriority(legacy.priority),
          status,
          created_at: createdAt,
          updated_at: updatedAt,
          closed_at: status === 'closed' ? updatedAt : null,
          last_reply_at: updatedAt,
        }
        this.insertTicketRow(ticket)
        const messages = Array.isArray(legacy.messages) ? legacy.messages : []
        for (const message of messages) {
          this.insertMessageRow({
            id: cleanString(message.id) || shortID(),
            ticket_id: ticket.id,
            author_role: message.author === 'admin' ? 'admin' : 'user',
            author_id: cleanString(message.author_id) || ticket.user_id,
            author_name: message.author === 'admin' ? '管理员' : ticket.user_name,
            body: cleanString(message.content || message.body),
            created_at: cleanString(message.created_at) || createdAt,
          })
        }
        this.insertEventRow({
          ticket_id: ticket.id,
          actor_role: 'system',
          actor_id: 'legacy-import',
          actor_name: '系统',
          event_type: 'imported',
          from_status: null,
          to_status: status,
          note: '从旧 JSON 存储导入',
          created_at: updatedAt,
        })
      }
    })
  }

  transaction(fn) {
    this.db.exec('BEGIN')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  insertTicketRow(ticket) {
    this.db.prepare(`
      INSERT INTO tickets (
        id, user_id, user_name, user_email, title, category, priority, status,
        created_at, updated_at, closed_at, last_reply_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ticket.id,
      ticket.user_id,
      ticket.user_name,
      ticket.user_email,
      ticket.title,
      ticket.category,
      ticket.priority,
      ticket.status,
      ticket.created_at,
      ticket.updated_at,
      ticket.closed_at,
      ticket.last_reply_at,
    )
  }

  insertMessageRow(message) {
    this.db.prepare(`
      INSERT INTO ticket_messages (
        id, ticket_id, author_role, author_id, author_name, body, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      message.id,
      message.ticket_id,
      message.author_role,
      message.author_id,
      message.author_name,
      message.body,
      message.created_at,
    )
  }

  insertEventRow(event) {
    this.db.prepare(`
      INSERT INTO ticket_events (
        ticket_id, actor_role, actor_id, actor_name, event_type, from_status, to_status, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.ticket_id,
      event.actor_role,
      event.actor_id,
      event.actor_name,
      event.event_type,
      event.from_status,
      event.to_status,
      event.note,
      event.created_at,
    )
  }

  insertImageRow(image) {
    this.db.prepare(`
      INSERT INTO ticket_message_images (
        id, ticket_id, message_id, uploader_role, uploader_id, original_name,
        mime_type, size_bytes, content, created_at, expires_at, expired_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      image.id,
      image.ticket_id,
      image.message_id,
      image.uploader_role,
      image.uploader_id,
      image.original_name,
      image.mime_type,
      image.size_bytes,
      image.content,
      image.created_at,
      image.expires_at,
      image.expired_at || null,
    )
  }

  insertRechargeEventRow(event) {
    this.db.prepare(`
      INSERT INTO recharge_events (
        order_id, plan_id, actor_role, actor_id, actor_name, event_type,
        from_status, to_status, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.order_id || null,
      event.plan_id || null,
      event.actor_role,
      event.actor_id,
      event.actor_name,
      event.event_type,
      event.from_status || null,
      event.to_status || null,
      event.note || '',
      event.created_at,
    )
  }

  cleanupExpiredImages(now = new Date()) {
    const expiredAt = now.toISOString()
    return this.db.prepare(`
      UPDATE ticket_message_images
      SET content = NULL, expired_at = ?
      WHERE expired_at IS NULL AND expires_at <= ? AND content IS NOT NULL
    `).run(expiredAt, expiredAt)
  }

  getRechargePlanRow(id) {
    return this.db.prepare('SELECT * FROM recharge_plans WHERE id = ?').get(id)
  }

  getRechargeOrderRow(id) {
    return this.db.prepare(`
      SELECT o.*, i.id AS proof_image_id, i.uploader_role AS proof_uploader_role,
        i.uploader_id AS proof_uploader_id, i.original_name AS proof_original_name,
        i.mime_type AS proof_mime_type, i.size_bytes AS proof_size_bytes,
        i.created_at AS proof_created_at
      FROM recharge_orders o
      LEFT JOIN recharge_proof_images i ON i.id = o.proof_image_id
      WHERE o.id = ?
    `).get(id)
  }

  createRechargePlan(actor, input) {
    const adminError = requireAdmin(actor)
    if (adminError) return adminError
    const valid = validateRechargePlanInput(input)
    if (valid.error) return { error: valid.error, status: 400 }

    const createdAt = nowISO()
    const plan = {
      id: shortID(),
      title: valid.title,
      amount: valid.amount,
      currency: valid.currency,
      payment_amount: valid.payment_amount,
      payment_currency: valid.payment_currency,
      credit_amount: valid.credit_amount,
      credit_currency: valid.credit_currency,
      instructions: valid.instructions,
      enabled: valid.enabled,
      sort_order: valid.sort_order,
      created_at: createdAt,
      updated_at: createdAt,
    }
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO recharge_plans (
          id, title, amount, currency, payment_amount, payment_currency, credit_amount,
          credit_currency, instructions, qr_original_name, qr_mime_type, qr_size_bytes,
          qr_content, enabled, sort_order, created_by_role, created_by_id, created_by_name,
          updated_by_role, updated_by_id, updated_by_name, created_at, updated_at, disabled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        plan.id,
        plan.title,
        plan.amount,
        plan.currency,
        plan.payment_amount,
        plan.payment_currency,
        plan.credit_amount,
        plan.credit_currency,
        plan.instructions,
        valid.qr_image.original_name,
        valid.qr_image.mime_type,
        valid.qr_image.size_bytes,
        valid.qr_image.content,
        plan.enabled,
        plan.sort_order,
        'admin',
        actor.id,
        actor.name || '',
        'admin',
        actor.id,
        actor.name || '',
        createdAt,
        createdAt,
        plan.enabled ? null : createdAt,
      )
      this.insertRechargeEventRow({
        plan_id: plan.id,
        actor_role: 'admin',
        actor_id: actor.id,
        actor_name: actor.name || '',
        event_type: 'plan_created',
        note: '创建充值方案',
        created_at: createdAt,
      })
    })
    return { plan: rowToRechargePlan(this.getRechargePlanRow(plan.id)) }
  }

  updateRechargePlan(actor, id, input) {
    const adminError = requireAdmin(actor)
    if (adminError) return adminError
    const current = this.getRechargePlanRow(id)
    if (!current) return { error: '充值方案不存在', status: 404 }
    const valid = validateRechargePlanInput(input, true)
    if (valid.error) return { error: valid.error, status: 400 }

    const updatedAt = nowISO()
    const next = {
      title: Object.hasOwn(valid, 'title') ? valid.title : current.title,
      amount: Object.hasOwn(valid, 'amount') ? valid.amount : current.amount,
      currency: Object.hasOwn(valid, 'currency') ? valid.currency : current.currency,
      payment_amount: Object.hasOwn(valid, 'payment_amount') ? valid.payment_amount : Object.hasOwn(valid, 'amount') ? valid.amount : current.payment_amount ?? current.amount,
      payment_currency: Object.hasOwn(valid, 'payment_currency') ? valid.payment_currency : Object.hasOwn(valid, 'currency') ? valid.currency : current.payment_currency || current.currency,
      credit_amount: Object.hasOwn(valid, 'credit_amount') ? valid.credit_amount : Object.hasOwn(valid, 'amount') ? valid.amount : current.credit_amount ?? current.amount,
      credit_currency: Object.hasOwn(valid, 'credit_currency') ? valid.credit_currency : Object.hasOwn(valid, 'currency') ? valid.currency : current.credit_currency || current.currency,
      instructions: Object.hasOwn(valid, 'instructions') ? valid.instructions : current.instructions || '',
      enabled: Object.hasOwn(valid, 'enabled') ? valid.enabled : current.enabled,
      sort_order: Object.hasOwn(valid, 'sort_order') ? valid.sort_order : current.sort_order,
      qr_original_name: valid.qr_image ? valid.qr_image.original_name : current.qr_original_name,
      qr_mime_type: valid.qr_image ? valid.qr_image.mime_type : current.qr_mime_type,
      qr_size_bytes: valid.qr_image ? valid.qr_image.size_bytes : current.qr_size_bytes,
      qr_content: valid.qr_image ? valid.qr_image.content : current.qr_content,
    }
    this.transaction(() => {
      this.db.prepare(`
        UPDATE recharge_plans
        SET title = ?, amount = ?, currency = ?, payment_amount = ?, payment_currency = ?,
          credit_amount = ?, credit_currency = ?, instructions = ?,
          qr_original_name = ?, qr_mime_type = ?, qr_size_bytes = ?, qr_content = ?,
          enabled = ?, sort_order = ?, updated_by_role = ?, updated_by_id = ?,
          updated_by_name = ?, updated_at = ?,
          disabled_at = CASE WHEN ? = 0 THEN COALESCE(disabled_at, ?) ELSE NULL END
        WHERE id = ?
      `).run(
        next.title,
        next.amount,
        next.currency,
        next.payment_amount,
        next.payment_currency,
        next.credit_amount,
        next.credit_currency,
        next.instructions,
        next.qr_original_name,
        next.qr_mime_type,
        next.qr_size_bytes,
        next.qr_content,
        next.enabled,
        next.sort_order,
        'admin',
        actor.id,
        actor.name || '',
        updatedAt,
        next.enabled,
        updatedAt,
        id,
      )
      this.insertRechargeEventRow({
        plan_id: id,
        actor_role: 'admin',
        actor_id: actor.id,
        actor_name: actor.name || '',
        event_type: 'plan_updated',
        note: '更新充值方案',
        created_at: updatedAt,
      })
    })
    return { plan: rowToRechargePlan(this.getRechargePlanRow(id)) }
  }

  setRechargePlanEnabled(actor, id, enabled) {
    return this.updateRechargePlan(actor, id, { enabled })
  }

  deleteRechargePlan(actor, id) {
    const adminError = requireAdmin(actor)
    if (adminError) return adminError
    const current = this.getRechargePlanRow(id)
    if (!current) return { error: '充值方案不存在', status: 404 }
    const orderCount = this.db.prepare('SELECT COUNT(*) AS count FROM recharge_orders WHERE plan_id = ?').get(id).count
    if (orderCount > 0) {
      const disabled = this.setRechargePlanEnabled(actor, id, false)
      return { deleted: false, plan: disabled.plan }
    }
    this.db.prepare('DELETE FROM recharge_plans WHERE id = ?').run(id)
    return { deleted: true, id }
  }

  listRechargePlans({ actor, includeDisabled = false } = {}) {
    const clauses = []
    const params = []
    if (!includeDisabled || actor?.role !== 'admin') clauses.push('enabled = 1')
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`
      SELECT * FROM recharge_plans
      ${where}
      ORDER BY sort_order ASC, created_at DESC
    `).all(...params)
    return { plans: rows.map(rowToRechargePlan), total: rows.length }
  }

  getRechargePlanQrImage(actor, id) {
    const row = this.getRechargePlanRow(id)
    if (!row) return { error: '二维码不存在', status: 404 }
    if (actor?.role !== 'admin' && !row.enabled) return { error: '二维码不存在', status: 404 }
    return {
      content: row.qr_content,
      mime_type: row.qr_mime_type,
    }
  }

  createRechargeOrder(actor, planId) {
    const plan = this.getRechargePlanRow(planId)
    if (!plan || !plan.enabled) return { error: '充值方案不存在', status: 404 }
    const createdAt = nowISO()
    const order = {
      id: shortID(),
      redeem_code: null,
    }
    order.redeem_code = normalizeRedeemCode(order.id)
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO recharge_orders (
          id, plan_id, user_id, user_name, user_email, amount, currency, payment_amount,
          payment_currency, credit_amount, credit_currency, plan_title, status,
          payment_reference, proof_image_id, admin_note, reject_reason, redeem_code,
          idempotency_key, sub2api_redeem_id, sub2api_result_json, sub2api_error,
          credit_attempt_count, created_at, updated_at, submitted_at, approved_at,
          crediting_at, credited_at, rejected_at, cancelled_at, expired_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        order.id,
        plan.id,
        actor.id,
        actor.name || '',
        actor.email || '',
        plan.amount,
        plan.currency,
        plan.payment_amount ?? plan.amount,
        plan.payment_currency || plan.currency,
        plan.credit_amount ?? plan.amount,
        plan.credit_currency || plan.currency,
        plan.title,
        'awaiting_proof',
        null,
        null,
        null,
        null,
        order.redeem_code,
        null,
        null,
        null,
        null,
        0,
        createdAt,
        createdAt,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      )
      this.insertRechargeEventRow({
        order_id: order.id,
        plan_id: plan.id,
        actor_role: actor.role === 'admin' ? 'admin' : 'user',
        actor_id: actor.id,
        actor_name: actor.name || '',
        event_type: 'order_created',
        to_status: 'awaiting_proof',
        note: '创建充值订单',
        created_at: createdAt,
      })
    })
    return { order: this.getRechargeOrder(actor, order.id).order }
  }

  canReadRechargeOrder(actor, order) {
    return actor?.role === 'admin' || order.user_id === actor?.id
  }

  listRechargeOrders(actor, filters = {}) {
    const page = Math.max(1, Number.parseInt(filters.page || '1', 10) || 1)
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(filters.page_size || '20', 10) || 20))
    const clauses = []
    const params = []
    if (actor.role !== 'admin') {
      clauses.push('o.user_id = ?')
      params.push(actor.id)
    } else {
      if (filters.status && filters.status !== 'all') {
        const status = cleanString(filters.status)
        if (RECHARGE_STATUSES.has(status)) {
          clauses.push('o.status = ?')
          params.push(status)
        }
      }
      if (filters.user_id) {
        clauses.push('o.user_id = ?')
        params.push(cleanString(filters.user_id))
      }
      if (filters.plan_id) {
        clauses.push('o.plan_id = ?')
        params.push(cleanString(filters.plan_id))
      }
      if (filters.payment_reference) {
        clauses.push('o.payment_reference LIKE ? ESCAPE ?')
        params.push(`%${escapeLike(cleanString(filters.payment_reference))}%`, '\\')
      }
      if (filters.created_from) {
        clauses.push('o.created_at >= ?')
        params.push(cleanString(filters.created_from))
      }
      if (filters.created_to) {
        clauses.push('o.created_at <= ?')
        params.push(cleanString(filters.created_to))
      }
      if (filters.q) {
        const like = `%${escapeLike(cleanString(filters.q))}%`
        clauses.push(`(
          o.id LIKE ? ESCAPE ? OR
          o.user_id LIKE ? ESCAPE ? OR
          o.user_name LIKE ? ESCAPE ? OR
          o.user_email LIKE ? ESCAPE ? OR
          o.plan_title LIKE ? ESCAPE ? OR
          o.payment_reference LIKE ? ESCAPE ? OR
          o.redeem_code LIKE ? ESCAPE ?
        )`)
        params.push(like, '\\', like, '\\', like, '\\', like, '\\', like, '\\', like, '\\', like, '\\')
      }
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const total = this.db.prepare(`SELECT COUNT(*) AS count FROM recharge_orders o ${where}`).get(...params).count
    const rows = this.db.prepare(`
      SELECT o.*, i.id AS proof_image_id, i.uploader_role AS proof_uploader_role,
        i.uploader_id AS proof_uploader_id, i.original_name AS proof_original_name,
        i.mime_type AS proof_mime_type, i.size_bytes AS proof_size_bytes,
        i.created_at AS proof_created_at
      FROM recharge_orders o
      LEFT JOIN recharge_proof_images i ON i.id = o.proof_image_id
      ${where}
      ORDER BY o.updated_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, pageSize, (page - 1) * pageSize)
    return {
      orders: rows.map(rowToRechargeOrder),
      page,
      page_size: pageSize,
      total,
    }
  }

  getRevenueStatistics(options = {}) {
    const from = cleanString(options.from)
    const to = cleanString(options.to)
    const currency = normalizeRevenueCurrencyFilter(options.currency)
    const preset = cleanString(options.preset) || 'custom'
    const now = options.now ? new Date(options.now) : new Date()
    const generatedAt = Number.isNaN(now.getTime()) ? nowISO() : now.toISOString()
    const params = []
    const timestampClauses = []

    for (const status of RECHARGE_REVENUE_STATUSES) {
      const field = RECHARGE_REVENUE_TIMESTAMP_FIELDS[status]
      timestampClauses.push(revenueRangeClause(status, field))
      params.push(status, from, to)
    }
    const clauses = [`(${timestampClauses.map((clause) => `(${clause})`).join(' OR ')})`]
    if (currency) {
      clauses.push('COALESCE(payment_currency, currency) = ?')
      params.push(currency)
    }

    const rows = this.db.prepare(`
      SELECT id, plan_id, user_id,
        COALESCE(payment_amount, amount) AS payment_amount,
        COALESCE(payment_currency, currency) AS payment_currency,
        plan_title, status,
        updated_at, submitted_at, approved_at, crediting_at, credited_at,
        rejected_at, cancelled_at, expired_at
      FROM recharge_orders
      WHERE ${clauses.join(' AND ')}
      ORDER BY updated_at ASC, id ASC
    `).all(...params)

    const currencyStats = new Map()
    const pipelineStats = new Map(RECHARGE_REVENUE_STATUSES.map((status) => [status, { count: 0, amounts: new Map() }]))
    const dailyStats = new Map()
    const topPlans = new Map()
    const topUsers = new Map()

    for (const row of rows) {
      const pipelineTimestamp = pipelineTimestampForOrder(row)
      if (pipelineTimestamp >= from && pipelineTimestamp < to) {
        const pipelineEntry = pipelineStats.get(row.status)
        pipelineEntry.count += 1
        pipelineEntry.amounts.set(row.payment_currency, (pipelineEntry.amounts.get(row.payment_currency) || 0) + moneyToCents(row.payment_amount))
      }

      if (row.status !== 'credited') continue
      const creditedAt = cleanString(row.credited_at)
      if (!creditedAt || creditedAt < from || creditedAt >= to) continue

      const amountCents = moneyToCents(row.payment_amount)
      const day = creditedAt.slice(0, 10)

      const currencyStat = currencyStats.get(row.payment_currency) || { payment_amount_cents: 0, payment_count: 0 }
      currencyStat.payment_amount_cents += amountCents
      currencyStat.payment_count += 1
      currencyStats.set(row.payment_currency, currencyStat)

      const dailyKey = `${day}:${row.payment_currency}`
      const dailyStat = dailyStats.get(dailyKey) || { date: day, currency: row.payment_currency, payment_amount_cents: 0, payment_count: 0 }
      dailyStat.payment_amount_cents += amountCents
      dailyStat.payment_count += 1
      dailyStats.set(dailyKey, dailyStat)

      const planKey = `${row.plan_id}:${row.payment_currency}`
      const planStat = topPlans.get(planKey) || {
        plan_id: row.plan_id,
        plan_title: row.plan_title,
        currency: row.payment_currency,
        payment_amount_cents: 0,
        payment_count: 0,
      }
      planStat.payment_amount_cents += amountCents
      planStat.payment_count += 1
      topPlans.set(planKey, planStat)

      const userKey = `${row.user_id}:${row.payment_currency}`
      const userStat = topUsers.get(userKey) || {
        masked_user_id: maskRevenueUserId(row.user_id),
        currency: row.payment_currency,
        payment_amount_cents: 0,
        payment_count: 0,
      }
      userStat.payment_amount_cents += amountCents
      userStat.payment_count += 1
      topUsers.set(userKey, userStat)
    }

    const currencies = [...currencyStats.entries()]
      .map(([currencyCode, stat]) => {
        const paymentAmount = centsToMoney(stat.payment_amount_cents)
        const averagePaymentAmount = roundMoney(stat.payment_count ? stat.payment_amount_cents / stat.payment_count / 100 : 0)
        return {
          currency: currencyCode,
          payment_amount: paymentAmount,
          payment_count: stat.payment_count,
          average_payment_amount: averagePaymentAmount,
          credited_amount: paymentAmount,
          credited_count: stat.payment_count,
          average_credited_amount: averagePaymentAmount,
        }
      })
      .sort((left, right) => left.currency.localeCompare(right.currency))

    const pipeline_snapshot = RECHARGE_REVENUE_STATUSES.map((status) => {
      const stat = pipelineStats.get(status)
      const amounts = [...stat.amounts.entries()]
        .map(([currencyCode, amountCents]) => {
          const paymentAmount = centsToMoney(amountCents)
          return { currency: currencyCode, payment_amount: paymentAmount, amount: paymentAmount }
        })
        .sort((left, right) => left.currency.localeCompare(right.currency))

      return {
        status,
        count: stat.count,
        amounts,
      }
    })

    const daily_series = [...dailyStats.values()]
      .map((stat) => {
        const paymentAmount = centsToMoney(stat.payment_amount_cents)
        return {
          date: stat.date,
          currency: stat.currency,
          payment_amount: paymentAmount,
          payment_count: stat.payment_count,
          credited_amount: paymentAmount,
          credited_count: stat.payment_count,
        }
      })
      .sort((left, right) => left.date.localeCompare(right.date) || left.currency.localeCompare(right.currency))

    const top_plans = [...topPlans.values()]
      .map((stat) => {
        const paymentAmount = centsToMoney(stat.payment_amount_cents)
        return {
          plan_id: stat.plan_id,
          plan_title: stat.plan_title,
          currency: stat.currency,
          payment_amount: paymentAmount,
          payment_count: stat.payment_count,
          credited_amount: paymentAmount,
          credited_count: stat.payment_count,
        }
      })
      .sort((left, right) => right.payment_amount - left.payment_amount || right.payment_count - left.payment_count || left.plan_title.localeCompare(right.plan_title) || left.plan_id.localeCompare(right.plan_id))

    const top_users = [...topUsers.values()]
      .map((stat) => {
        const paymentAmount = centsToMoney(stat.payment_amount_cents)
        return {
          masked_user_id: stat.masked_user_id,
          currency: stat.currency,
          payment_amount: paymentAmount,
          payment_count: stat.payment_count,
          credited_amount: paymentAmount,
          credited_count: stat.payment_count,
        }
      })
      .sort((left, right) => right.payment_amount - left.payment_amount || right.payment_count - left.payment_count || left.masked_user_id.localeCompare(right.masked_user_id))

    return {
      range: {
        from,
        to,
        preset,
        currency: currency || null,
      },
      currencies,
      pipeline_snapshot,
      daily_series,
      top_plans,
      top_users,
      generated_at: generatedAt,
    }
  }

  getRechargeOrder(actor, id) {
    const row = this.getRechargeOrderRow(id)
    const order = rowToRechargeOrder(row)
    if (!order || !this.canReadRechargeOrder(actor, order)) return { error: '充值订单不存在', status: 404 }
    const events = this.db.prepare(`
      SELECT * FROM recharge_events WHERE order_id = ? ORDER BY created_at ASC, id ASC
    `).all(id).map(rowToRechargeEvent)
    return { order: { ...order, events } }
  }

  deleteRechargeOrder(actor, id) {
    const row = this.getRechargeOrderRow(id)
    const order = rowToRechargeOrder(row)
    if (!order || !this.canReadRechargeOrder(actor, order)) return { error: '充值订单不存在', status: 404 }
    this.db.prepare('DELETE FROM recharge_orders WHERE id = ?').run(id)
    return { deleted: true, id }
  }

  attachRechargeProof(actor, orderId, input = {}) {
    const row = this.getRechargeOrderRow(orderId)
    const current = rowToRechargeOrder(row)
    if (!current || !this.canReadRechargeOrder(actor, current)) return { error: '充值订单不存在', status: 404 }
    if (actor.role === 'admin' && current.user_id !== actor.id) return { error: '管理员不能代替用户上传付款凭证', status: 403 }
    if (current.status !== 'awaiting_proof') return { error: '当前充值订单状态不能上传付款凭证', status: 400 }
    const providedPaymentReference = cleanString(input.payment_reference)
    const paymentReference = providedPaymentReference || `AUTO-${orderId}`
    if (paymentReference.length > 120) return { error: '付款流水号不能超过 120 个字符', status: 400 }
    const proof = validateRechargeImage(input.proof, '付款凭证')
    if (proof.error) return { error: proof.error, status: 400 }

    const updatedAt = nowISO()
    const imageId = shortID()
    this.transaction(() => {
      if (current.proof_image?.id) {
        this.db.prepare('DELETE FROM recharge_proof_images WHERE id = ?').run(current.proof_image.id)
      }
      this.db.prepare(`
        INSERT INTO recharge_proof_images (
          id, order_id, uploader_role, uploader_id, original_name, mime_type,
          size_bytes, content, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        imageId,
        orderId,
        actor.role === 'admin' ? 'admin' : 'user',
        actor.id,
        proof.original_name,
        proof.mime_type,
        proof.size_bytes,
        proof.content,
        updatedAt,
      )
      this.db.prepare(`
        UPDATE recharge_orders
        SET status = 'submitted', payment_reference = ?, proof_image_id = ?,
          updated_at = ?, submitted_at = ?
        WHERE id = ?
      `).run(paymentReference, imageId, updatedAt, updatedAt, orderId)
      this.insertRechargeEventRow({
        order_id: orderId,
        plan_id: current.plan_id,
        actor_role: actor.role === 'admin' ? 'admin' : 'user',
        actor_id: actor.id,
        actor_name: actor.name || '',
        event_type: 'proof_submitted',
        from_status: current.status,
        to_status: 'submitted',
        note: '提交付款凭证',
        created_at: updatedAt,
      })
    })
    return this.getRechargeOrder(actor, orderId)
  }

  markRechargeApproved(actor, orderId, note = '') {
    return this.updateRechargeOrderStatus({
      actor,
      orderId,
      from: ['submitted'],
      to: 'approved',
      eventType: 'approved',
      note: cleanString(note),
      update: (current, updatedAt) => {
        this.db.prepare(`
          UPDATE recharge_orders
          SET status = 'approved', admin_note = ?, updated_at = ?, approved_at = ?,
            reject_reason = NULL, rejected_at = NULL
          WHERE id = ?
        `).run(cleanString(note), updatedAt, updatedAt, current.id)
      },
    })
  }

  rejectRechargeOrder(actor, orderId, reason) {
    const rejectReason = cleanString(reason)
    if (!rejectReason) return { error: '请填写拒绝原因', status: 400 }
    return this.updateRechargeOrderStatus({
      actor,
      orderId,
      from: ['submitted', 'approved', 'credit_failed'],
      to: 'rejected',
      eventType: 'rejected',
      note: rejectReason,
      update: (current, updatedAt) => {
        this.db.prepare(`
          UPDATE recharge_orders
          SET status = 'rejected', reject_reason = ?, updated_at = ?, rejected_at = ?
          WHERE id = ?
        `).run(rejectReason, updatedAt, updatedAt, current.id)
      },
    })
  }

  markRechargeCrediting(actor, orderId, request = {}) {
    const idempotencyKey = cleanString(request.idempotency_key)
    return this.updateRechargeOrderStatus({
      actor,
      orderId,
      from: ['approved', 'credit_failed'],
      to: 'crediting',
      eventType: 'crediting',
      note: '开始发放 Sub2API 余额',
      update: (current, updatedAt) => {
        this.db.prepare(`
          UPDATE recharge_orders
          SET status = 'crediting', idempotency_key = ?, sub2api_error = NULL,
            updated_at = ?, crediting_at = ?, credit_attempt_count = credit_attempt_count + 1
          WHERE id = ?
        `).run(idempotencyKey, updatedAt, updatedAt, current.id)
      },
    })
  }

  markRechargeCreditSuccess(actor, orderId, result = {}) {
    return this.updateRechargeOrderStatus({
      actor,
      orderId,
      from: ['crediting'],
      to: 'credited',
      eventType: 'credit_success',
      note: 'Sub2API 余额发放成功',
      update: (current, updatedAt) => {
        this.db.prepare(`
          UPDATE recharge_orders
          SET status = 'credited', sub2api_redeem_id = ?, sub2api_result_json = ?,
            sub2api_error = NULL, updated_at = ?, credited_at = ?
          WHERE id = ?
        `).run(
          cleanString(result.sub2api_redeem_id),
          jsonString(result.result ?? result),
          updatedAt,
          updatedAt,
          current.id,
        )
      },
    })
  }

  markRechargeCreditFailure(actor, orderId, error) {
    const message = cleanString(typeof error === 'string' ? error : error?.error || error?.message)
    return this.updateRechargeOrderStatus({
      actor,
      orderId,
      from: ['crediting'],
      to: 'credit_failed',
      eventType: 'credit_failure',
      note: message,
      update: (current, updatedAt) => {
        this.db.prepare(`
          UPDATE recharge_orders
          SET status = 'credit_failed', sub2api_error = ?, updated_at = ?
          WHERE id = ?
        `).run(message, updatedAt, current.id)
      },
    })
  }

  cancelRechargeOrder(actor, orderId) {
    const row = this.getRechargeOrderRow(orderId)
    const current = rowToRechargeOrder(row)
    if (!current || !this.canReadRechargeOrder(actor, current)) return { error: '充值订单不存在', status: 404 }
    if (current.status !== 'awaiting_proof') return { error: '当前充值订单状态不能取消', status: 400 }
    return this.updateRechargeOrderStatus({
      actor,
      orderId,
      from: ['awaiting_proof'],
      to: 'cancelled',
      eventType: 'cancelled',
      note: '取消充值订单',
      adminOnly: false,
      update: (order, updatedAt) => {
        this.db.prepare(`
          UPDATE recharge_orders
          SET status = 'cancelled', updated_at = ?, cancelled_at = ?
          WHERE id = ?
        `).run(updatedAt, updatedAt, order.id)
      },
    })
  }

  expireRechargeOrder(actor, orderId) {
    return this.updateRechargeOrderStatus({
      actor,
      orderId,
      from: ['awaiting_proof', 'submitted'],
      to: 'expired',
      eventType: 'expired',
      note: '充值订单已过期',
      update: (current, updatedAt) => {
        this.db.prepare(`
          UPDATE recharge_orders
          SET status = 'expired', updated_at = ?, expired_at = ?
          WHERE id = ?
        `).run(updatedAt, updatedAt, current.id)
      },
    })
  }

  updateRechargeOrderStatus({ actor, orderId, from, to, eventType, note, update, adminOnly = true }) {
    if (adminOnly) {
      const adminError = requireAdmin(actor)
      if (adminError) return adminError
    }
    if (!RECHARGE_STATUSES.has(to)) return { error: '充值订单状态无效', status: 400 }
    const row = this.getRechargeOrderRow(orderId)
    const current = rowToRechargeOrder(row)
    if (!current || !this.canReadRechargeOrder(actor, current)) return { error: '充值订单不存在', status: 404 }
    if (!from.includes(current.status)) return { error: '当前充值订单状态不能执行此操作', status: 400 }

    const updatedAt = nowISO()
    this.transaction(() => {
      update(current, updatedAt)
      this.insertRechargeEventRow({
        order_id: orderId,
        plan_id: current.plan_id,
        actor_role: actor.role === 'admin' ? 'admin' : 'user',
        actor_id: actor.id,
        actor_name: actor.name || '',
        event_type: eventType,
        from_status: current.status,
        to_status: to,
        note,
        created_at: updatedAt,
      })
    })
    return this.getRechargeOrder(actor, orderId)
  }

  getRechargeProofImage(actor, orderId) {
    const orderResult = this.getRechargeOrder(actor, orderId)
    if (!orderResult.order?.proof_image) return { error: '付款凭证不存在', status: 404 }
    const row = this.db.prepare(`
      SELECT * FROM recharge_proof_images WHERE id = ?
    `).get(orderResult.order.proof_image.id)
    if (!row) return { error: '付款凭证不存在', status: 404 }
    return {
      content: row.content,
      mime_type: row.mime_type,
    }
  }

  createTicket(actor, input) {
    const valid = validateTicketInput(input)
    if (valid.error) return { error: valid.error }

    const createdAt = nowISO()
    const ticket = {
      id: shortID(),
      user_id: actor.id,
      user_name: actor.name,
      user_email: actor.email,
      title: valid.title,
      category: valid.category,
      priority: valid.priority,
      status: 'open',
      created_at: createdAt,
      updated_at: createdAt,
      closed_at: null,
      last_reply_at: createdAt,
    }

    this.transaction(() => {
      this.insertTicketRow(ticket)
      this.insertMessageRow({
        id: shortID(),
        ticket_id: ticket.id,
        author_role: actor.role === 'admin' ? 'admin' : 'user',
        author_id: actor.id,
        author_name: actor.name,
        body: valid.content,
        created_at: createdAt,
      })
      this.insertEventRow({
        ticket_id: ticket.id,
        actor_role: actor.role === 'admin' ? 'admin' : 'user',
        actor_id: actor.id,
        actor_name: actor.name,
        event_type: 'created',
        from_status: null,
        to_status: 'open',
        note: '创建工单',
        created_at: createdAt,
      })
    })

    return { ticket: this.getTicket(ticket.id, actor) }
  }

  listTickets(actor, filters = {}) {
    const page = Math.max(1, Number.parseInt(filters.page || '1', 10) || 1)
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(filters.page_size || '20', 10) || 20))
    const clauses = []
    const params = []

    if (actor.role !== 'admin') {
      clauses.push('t.user_id = ?')
      params.push(actor.id)
    } else {
      if (filters.status && filters.status !== 'all') {
        clauses.push('t.status = ?')
        params.push(cleanString(filters.status))
      }
      if (filters.category && filters.category !== 'all') {
        clauses.push('t.category = ?')
        params.push(cleanString(filters.category))
      }
      if (filters.priority && filters.priority !== 'all') {
        clauses.push('t.priority = ?')
        params.push(cleanString(filters.priority))
      }
      if (filters.user_id) {
        clauses.push('t.user_id = ?')
        params.push(cleanString(filters.user_id))
      }
      if (filters.q) {
        const q = `%${escapeLike(cleanString(filters.q))}%`
        clauses.push('(t.title LIKE ? ESCAPE \'\\\' OR t.user_id LIKE ? ESCAPE \'\\\' OR t.user_name LIKE ? ESCAPE \'\\\' OR t.user_email LIKE ? ESCAPE \'\\\')')
        params.push(q, q, q, q)
      }
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const total = this.db.prepare(`SELECT COUNT(*) AS count FROM tickets t ${where}`).get(...params).count
    const rows = this.db.prepare(`
      SELECT t.*, (
        SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id
      ) AS message_count
      FROM tickets t
      ${where}
      ORDER BY t.updated_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, pageSize, (page - 1) * pageSize)

    return {
      tickets: rows.map(rowToTicket),
      page,
      page_size: pageSize,
      total,
    }
  }

  getTicket(id, actor) {
    const row = this.db.prepare(`
      SELECT t.*, (
        SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id
      ) AS message_count
      FROM tickets t
      WHERE t.id = ?
    `).get(id)
    const ticket = rowToTicket(row)
    if (!ticket) return null
    if (actor.role !== 'admin' && ticket.user_id !== actor.id) return null
    const messages = this.db.prepare(`
      SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY created_at ASC
    `).all(id).map(rowToMessage)
    const imageRows = this.db.prepare(`
      SELECT * FROM ticket_message_images WHERE ticket_id = ? ORDER BY created_at ASC, id ASC
    `).all(id)
    const messagesById = new Map(messages.map((message) => [message.id, message]))
    for (const imageRow of imageRows) {
      const message = messagesById.get(imageRow.message_id)
      if (message) message.images.push(rowToImage(imageRow))
    }
    const events = this.db.prepare(`
      SELECT * FROM ticket_events WHERE ticket_id = ? ORDER BY created_at ASC, id ASC
    `).all(id).map(rowToEvent)
    return { ...ticket, messages, events }
  }

  addMessage(id, actor, body, images = []) {
    const content = cleanString(body)
    const replyImages = Array.isArray(images) ? images : []
    if (!content && replyImages.length === 0) return { error: '请填写回复内容或上传图片' }
    if (content.length > 5000) return { error: '回复不能超过 5000 个字符' }
    const current = this.getTicket(id, actor)
    if (!current) return { error: '工单不存在', status: 404 }
    if (current.status === 'closed' && actor.role !== 'admin') {
      return { error: '工单已关闭，无法继续回复', status: 400 }
    }

    const createdAt = nowISO()
    const messageId = shortID()
    const nextStatus = actor.role === 'admin' ? 'answered' : 'open'
    const fromStatus = current.status
    this.transaction(() => {
      this.insertMessageRow({
        id: messageId,
        ticket_id: id,
        author_role: actor.role === 'admin' ? 'admin' : 'user',
        author_id: actor.id,
        author_name: actor.name,
        body: content,
        created_at: createdAt,
      })
      for (const image of replyImages) {
        this.insertImageRow({
          id: shortID(),
          ticket_id: id,
          message_id: messageId,
          uploader_role: actor.role === 'admin' ? 'admin' : 'user',
          uploader_id: actor.id,
          original_name: cleanString(image.name),
          mime_type: image.type,
          size_bytes: image.content.length,
          content: image.content,
          created_at: createdAt,
          expires_at: imageExpiresAt(createdAt),
        })
      }
      this.db.prepare(`
        UPDATE tickets
        SET status = ?, updated_at = ?, last_reply_at = ?, closed_at = CASE WHEN ? = 'closed' THEN closed_at ELSE NULL END
        WHERE id = ?
      `).run(nextStatus, createdAt, createdAt, nextStatus, id)
      this.insertEventRow({
        ticket_id: id,
        actor_role: actor.role === 'admin' ? 'admin' : 'user',
        actor_id: actor.id,
        actor_name: actor.name,
        event_type: 'message',
        from_status: fromStatus,
        to_status: nextStatus,
        note: actor.role === 'admin' ? '管理员回复' : '用户补充',
        created_at: createdAt,
      })
    })
    this.cleanupExpiredImages()
    return { ticket: this.getTicket(id, actor) }
  }

  getImageContent(ticketId, imageId, actor) {
    this.cleanupExpiredImages()
    const current = this.getTicket(ticketId, actor)
    if (!current) return { error: '图片不存在', status: 404 }
    const row = this.db.prepare(`
      SELECT * FROM ticket_message_images WHERE ticket_id = ? AND id = ?
    `).get(ticketId, imageId)
    if (!row) return { error: '图片不存在', status: 404 }
    if (!row.content) return { error: '图片已过期', status: 410, expired: true }
    return {
      content: row.content,
      mime_type: row.mime_type,
    }
  }

  updateStatus(id, actor, status) {
    if (actor.role !== 'admin') return { error: '只有管理员可以修改工单状态', status: 403 }
    if (!STATUSES.has(status)) return { error: '状态无效', status: 400 }
    const current = this.getTicket(id, actor)
    if (!current) return { error: '工单不存在', status: 404 }
    const updatedAt = nowISO()
    this.transaction(() => {
      this.db.prepare(`
        UPDATE tickets
        SET status = ?, updated_at = ?, closed_at = ?
        WHERE id = ?
      `).run(status, updatedAt, status === 'closed' ? updatedAt : null, id)
      this.insertEventRow({
        ticket_id: id,
        actor_role: 'admin',
        actor_id: actor.id,
        actor_name: actor.name,
        event_type: 'status_changed',
        from_status: current.status,
        to_status: status,
        note: '修改工单状态',
        created_at: updatedAt,
      })
    })
    return { ticket: this.getTicket(id, actor) }
  }

  deleteTicket(id, actor) {
    if (actor.role !== 'admin') return { error: '只有管理员可以删除工单', status: 403 }
    const current = this.getTicket(id, actor)
    if (!current) return { error: '工单不存在', status: 404 }
    this.db.prepare('DELETE FROM tickets WHERE id = ?').run(id)
    return { deleted: true, id }
  }

  adminSummary() {
    const statusRows = this.db.prepare(`
      SELECT status, COUNT(*) AS count FROM tickets GROUP BY status
    `).all()
    const byStatus = { open: 0, answered: 0, closed: 0 }
    for (const row of statusRows) {
      byStatus[row.status] = row.count
    }
    const total = this.db.prepare('SELECT COUNT(*) AS count FROM tickets').get().count
    const today = new Date().toISOString().slice(0, 10)
    const todayCreated = this.db.prepare(`
      SELECT COUNT(*) AS count FROM tickets WHERE created_at >= ?
    `).get(`${today}T00:00:00.000Z`).count
    const users = this.db.prepare(`
      SELECT COUNT(DISTINCT user_id) AS count FROM tickets
    `).get().count
    return {
      total,
      today_created: todayCreated,
      users,
      open: byStatus.open,
      answered: byStatus.answered,
      closed: byStatus.closed,
    }
  }
}
