import { createServer } from 'node:http'
import { createReadStream, existsSync } from 'node:fs'
import { extname, normalize, resolve } from 'node:path'
import {
  assertValidSub2apiCreateAndRedeemResult,
  idempotencyKeyForOrder,
  redactSecrets,
  toPositiveSafeInteger,
} from './sub2apiAdminClient.js'

const MAX_BODY_SIZE = 1024 * 1024
const REPLY_MAX_BODY_SIZE = 100 * 1024 * 1024
const MAX_REPLY_IMAGES = 5
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const DEFAULT_QR_IMAGE_BYTES = 2 * 1024 * 1024
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const REVENUE_PRESETS = new Set(['today', '7d', '30d', 'all'])
const REVENUE_CURRENCY_PATTERN = /^[A-Z][A-Z0-9_]{2,9}$/
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const OFFSET_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i
const REVENUE_ALL_FROM = '0000-01-01T00:00:00.000Z'
const REVENUE_ALL_TO = '9999-12-31T23:59:59.999Z'

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

function cleanBaseURL(value) {
  return String(value || '').replace(/\/+$/, '')
}

function normalizePublicBasePath(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (raw.includes('?') || raw.includes('#')) {
    throw new Error('PUBLIC_BASE_PATH must not contain ? or #')
  }
  const withLeadingSlash = raw.startsWith('/') ? raw : `/${raw}`
  const normalized = withLeadingSlash.replace(/\/+$/, '')
  if (!normalized || normalized === '/') return ''
  if (normalized.includes('//')) {
    throw new Error('PUBLIC_BASE_PATH must not contain //')
  }
  return normalized
}

function stripPublicBasePath(reqUrl, publicBasePath) {
  if (!publicBasePath) return reqUrl
  if (reqUrl.pathname !== publicBasePath && !reqUrl.pathname.startsWith(`${publicBasePath}/`)) {
    return reqUrl
  }
  const routedUrl = new URL(reqUrl)
  routedUrl.pathname = reqUrl.pathname === publicBasePath ? '/' : reqUrl.pathname.slice(publicBasePath.length)
  return routedUrl
}

function extractBearerToken(req, reqUrl) {
  const queryToken = reqUrl.searchParams.get('token')
  if (queryToken) return queryToken.trim()
  const authHeader = req.headers.authorization || req.headers.Authorization || ''
  const parts = String(authHeader).split(' ')
  if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
    return parts[1].trim()
  }
  return ''
}

function normalizeSub2apiPayload(payload) {
  if (payload && typeof payload === 'object' && 'code' in payload) {
    if (payload.code !== 0) {
      throw Object.assign(new Error(payload.message || 'sub2api token 校验失败'), { status: 401 })
    }
    return payload.data
  }
  return payload
}

function publicActor(user, secrets = []) {
  return redactSecrets(user, secrets)
}

function hasAdminRole(user) {
  const role = String(user?.role || user?.user_role || user?.type || '').trim().toLowerCase()
  if (['admin', 'administrator', 'super_admin', 'channel_admin'].includes(role)) return true
  if (user?.is_admin === true || user?.isAdmin === true) return true
  const permissions = Array.isArray(user?.permissions) ? user.permissions : []
  return permissions.some((permission) => String(permission).toLowerCase().includes('admin'))
}

function normalizeActor(user) {
  const status = user?.status || 'active'
  if (status !== 'active') {
    throw Object.assign(new Error('sub2api 用户已停用'), { status: 401 })
  }
  const id = String(user?.id || '').trim()
  if (!id) {
    throw Object.assign(new Error('sub2api 用户响应缺少 id'), { status: 401 })
  }
  const name = String(user?.display_name || user?.nickname || user?.username || user?.email || `用户 ${id}`).trim()
  return {
    id,
    name,
    email: String(user?.email || '').trim(),
    role: hasAdminRole(user) ? 'admin' : 'user',
    raw: user,
  }
}

export async function authenticateRequest(req, reqUrl, options) {
  const token = extractBearerToken(req, reqUrl)
  if (!token) {
    throw Object.assign(new Error('缺少 sub2api token'), { status: 401 })
  }

  const baseURL = cleanBaseURL(options.sub2apiBaseUrl)
  if (!baseURL) {
    throw Object.assign(new Error('服务未配置 SUB2API_BASE_URL'), { status: 500 })
  }

  const response = await options.fetchImpl(`${baseURL}/api/v1/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!response.ok) {
    throw Object.assign(new Error('sub2api token 无效或已过期'), { status: 401 })
  }
  const payload = await response.json()
  return normalizeActor(normalizeSub2apiPayload(payload))
}

async function readBody(req, maxSize = MAX_BODY_SIZE) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxSize) {
      throw Object.assign(new Error('请求体过大'), { status: 413 })
    }
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('请求 JSON 格式无效'), { status: 400 })
  }
}

function stripDataUrl(value) {
  const input = String(value || '').trim()
  const match = input.match(/^data:([^;,]+);base64,(.*)$/is)
  if (match) {
    return { declaredType: match[1].toLowerCase(), base64: match[2] }
  }
  return { declaredType: '', base64: input }
}

function isValidBase64(value) {
  const compact = String(value || '').replace(/\s+/g, '')
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return false
  const paddingIndex = compact.indexOf('=')
  return paddingIndex === -1 || /^=+$/.test(compact.slice(paddingIndex))
}

function detectedImageType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buffer.length >= 6 && (buffer.subarray(0, 6).equals(Buffer.from('GIF87a')) || buffer.subarray(0, 6).equals(Buffer.from('GIF89a')))) {
    return 'image/gif'
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).equals(Buffer.from('RIFF')) && buffer.subarray(8, 12).equals(Buffer.from('WEBP'))) {
    return 'image/webp'
  }
  return ''
}

function normalizeReplyImages(images) {
  if (images == null) return { images: [] }
  if (!Array.isArray(images)) return { error: '图片格式无效' }
  if (images.length > MAX_REPLY_IMAGES) return { error: '最多只能上传 5 张图片' }

  const normalized = []
  for (const image of images) {
    if (!image || typeof image !== 'object') return { error: '图片格式无效' }
    const type = String(image.type || '').trim().toLowerCase()
    const name = String(image.name || '').trim()
    if (!IMAGE_MIME_TYPES.has(type)) return { error: '图片类型不支持' }

    const { declaredType, base64 } = stripDataUrl(image.data)
    if (declaredType && declaredType !== type) return { error: '图片 MIME 类型不匹配' }
    if (!isValidBase64(base64)) return { error: '图片 base64 格式无效' }

    const content = Buffer.from(base64.replace(/\s+/g, ''), 'base64')
    if (!content.length) return { error: '图片内容不能为空' }
    if (content.length > MAX_IMAGE_BYTES) return { error: '单张图片不能超过 10 MiB' }
    const detectedType = detectedImageType(content)
    if (detectedType !== type) return { error: '图片 MIME 类型不匹配' }

    normalized.push({ name, type, content })
  }
  return { images: normalized }
}

function normalizeRechargeQrImage(image, maxBytes = DEFAULT_QR_IMAGE_BYTES) {
  if (image == null) return { error: '请上传二维码图片' }
  if (!image || typeof image !== 'object') return { error: '二维码图片格式无效' }

  const type = String(image.type || image.mime_type || '').trim().toLowerCase()
  const name = String(image.name || image.original_name || '').trim()
  if (!IMAGE_MIME_TYPES.has(type)) return { error: '二维码图片类型不支持' }

  const { declaredType, base64 } = stripDataUrl(image.data)
  if (declaredType && declaredType !== type) return { error: '二维码图片 MIME 类型不匹配' }
  if (!isValidBase64(base64)) return { error: '二维码图片 base64 格式无效' }

  const content = Buffer.from(base64.replace(/\s+/g, ''), 'base64')
  if (!content.length) return { error: '二维码图片内容不能为空' }
  if (content.length > maxBytes) return { error: `二维码图片不能超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB` }
  const detectedType = detectedImageType(content)
  if (detectedType !== type) return { error: '二维码图片 MIME 类型不匹配' }

  return { image: { name, type, content } }
}

function normalizeRechargePlanBody(body, { partial = false, maxQrBytes = DEFAULT_QR_IMAGE_BYTES } = {}) {
  const input = { ...body }
  if (!partial || Object.hasOwn(input, 'qr_image')) {
    const imageResult = normalizeRechargeQrImage(input.qr_image, maxQrBytes)
    if (imageResult.error) return { error: imageResult.error }
    input.qr_image = imageResult.image
  }
  return { input }
}

function rejectUnexpectedKeys(body, allowed, message) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: '请求 JSON 格式无效' }
  const unexpected = Object.keys(body).filter((key) => !allowed.has(key))
  if (unexpected.length) return { error: message }
  return null
}

function publicRechargePlan(plan) {
  return {
    id: plan.id,
    payment_amount: plan.payment_amount,
    payment_currency: plan.payment_currency,
    credit_amount: plan.credit_amount,
    credit_currency: plan.credit_currency,
    amount: plan.amount,
    currency: plan.currency,
    title: plan.title,
    instructions: plan.instructions,
    qr_url: `/api/recharge/plans/${plan.id}/qr`,
  }
}

function publicRechargeOrder(order) {
  if (!order) return order
  const {
    idempotency_key,
    sub2api_redeem_id,
    sub2api_result,
    sub2api_error,
    credit_attempt_count,
    retry_eligible,
    ...publicOrder
  } = order
  if (Array.isArray(publicOrder.events)) {
    publicOrder.events = publicOrder.events.map(publicRechargeEvent)
  }
  return publicOrder
}

function publicRechargeEvent(event) {
  if (!event) return event
  if (['crediting', 'credit_success', 'credit_failure'].includes(event.event_type)) {
    return { ...event, note: '' }
  }
  return event
}

function publicRechargeOrderResult(result) {
  if (!result || result.error) return result
  return {
    ...result,
    order: result.order ? publicRechargeOrder(result.order) : result.order,
    orders: Array.isArray(result.orders) ? result.orders.map(publicRechargeOrder) : result.orders,
  }
}

function normalizeRechargeProofImage(image, maxBytes = MAX_IMAGE_BYTES) {
  if (image == null) return { error: '请上传付款凭证' }
  if (Array.isArray(image)) return { error: '请上传且仅上传一张付款凭证' }
  if (!image || typeof image !== 'object') return { error: '图片格式无效' }

  const type = String(image.type || '').trim().toLowerCase()
  const name = String(image.name || '').trim()
  if (!IMAGE_MIME_TYPES.has(type)) return { error: '图片类型不支持' }

  const { declaredType, base64 } = stripDataUrl(image.data)
  if (declaredType && declaredType !== type) return { error: '图片 MIME 类型不匹配' }
  if (!isValidBase64(base64)) return { error: '图片 base64 格式无效' }

  const content = Buffer.from(base64.replace(/\s+/g, ''), 'base64')
  if (!content.length) return { error: '图片内容不能为空' }
  if (content.length > maxBytes) return { error: `单张图片不能超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB` }
  const detectedType = detectedImageType(content)
  if (detectedType !== type) return { error: '图片 MIME 类型不匹配' }

  return { image: { name, type, content } }
}

function send(res, status, body, headers = {}) {
  const isText = typeof body === 'string'
  const payload = isText ? body : JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'X-Frame-Options': 'ALLOWALL',
    'Content-Security-Policy': 'frame-ancestors *',
    ...headers,
  })
  res.end(payload)
}

function sendJSON(res, status, body) {
  send(res, status, body, { 'Content-Type': 'application/json; charset=utf-8' })
}

function writeSseEvent(res, event, data) {
  res.write(`event: ${event}\n`)
  res.write(`data: ${JSON.stringify(data)}\n\n`)
}

function sendSseHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Frame-Options': 'ALLOWALL',
    'Content-Security-Policy': 'frame-ancestors *',
  })
  res.write(`:${' '.repeat(2048)}\n`)
  res.write(': connected\n\n')
}

function createTicketEvent(type, ticket, actor) {
  return {
    type,
    ticket_id: ticket.id,
    user_id: ticket.user_id,
    actor_id: actor.id,
    actor_role: actor.role,
  }
}

function createDeletedTicketEvent(ticket, actor) {
  return {
    type: 'ticket_deleted',
    ticket_id: ticket.id,
    user_id: ticket.user_id,
    actor_id: actor.id,
    actor_role: actor.role,
  }
}

function shouldReceiveEvent(actor, event) {
  return actor.role === 'admin' || String(actor.id) === String(event.user_id)
}

function createRechargeEvent(type, payload, actor) {
  const event = {
    type,
    order_id: payload?.order_id || null,
    plan_id: payload?.plan_id || null,
    user_id: payload?.user_id || null,
    status: payload?.status || '',
    actor_role: actor.role,
    actor_id: actor.id,
  }
  if (Object.hasOwn(payload || {}, 'enabled')) {
    event.enabled = Boolean(payload.enabled)
  }
  return event
}

function shouldReceiveRechargeEvent(actor, event) {
  if (actor.role === 'admin') return true
  if (String(actor.id) === String(event.user_id)) return true
  return event.enabled === true
}

function rechargeCreditEventType(order) {
  return order.status === 'credited' ? 'credited' : 'credit_failed'
}

function sendBuffer(res, status, body, headers = {}) {
  res.writeHead(status, {
    'X-Frame-Options': 'ALLOWALL',
    'Content-Security-Policy': 'frame-ancestors *',
    ...headers,
  })
  res.end(body)
}

function statusFromError(error) {
  return Number.isInteger(error?.status) ? error.status : 500
}

function queryObject(reqUrl) {
  return Object.fromEntries(reqUrl.searchParams.entries())
}

function parseRevenueDate(value, boundary) {
  const input = String(value || '').trim()
  if (!input) return { error: '请选择收入统计日期范围' }
  if (DATE_ONLY_PATTERN.test(input)) {
    const date = new Date(`${input}T00:00:00.000Z`)
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== input) {
      return { error: '收入统计日期格式无效' }
    }
    if (boundary === 'to') date.setUTCDate(date.getUTCDate() + 1)
    return { value: date.toISOString() }
  }
  if (!OFFSET_TIMESTAMP_PATTERN.test(input)) {
    return { error: '收入统计时间戳必须包含 Z 或时区偏移' }
  }
  const date = new Date(input)
  if (Number.isNaN(date.getTime())) return { error: '收入统计日期格式无效' }
  return { value: date.toISOString() }
}

function normalizeRevenueCurrency(value) {
  const input = String(value || '').trim()
  if (!input) return { value: '' }
  const currency = input.toUpperCase()
  if (!REVENUE_CURRENCY_PATTERN.test(currency)) {
    return { error: '收入统计币种格式无效' }
  }
  return { value: currency }
}

function resolveRevenueNow(context) {
  const source = context.revenueStatsNow
  const value = typeof source === 'function' ? source() : source
  const date = value ? new Date(value) : new Date()
  if (Number.isNaN(date.getTime())) return new Date()
  return date
}

function presetRevenueRange(preset, now) {
  if (preset === 'all') return { from: REVENUE_ALL_FROM, to: REVENUE_ALL_TO }
  if (preset === 'today') {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    const to = new Date(from)
    to.setUTCDate(to.getUTCDate() + 1)
    return { from: from.toISOString(), to: to.toISOString() }
  }
  const days = preset === '7d' ? 7 : 30
  return {
    from: new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString(),
    to: now.toISOString(),
  }
}

function normalizeRevenueStatsQuery(reqUrl, context) {
  const preset = String(reqUrl.searchParams.get('preset') || '30d').trim()
  if (!REVENUE_PRESETS.has(preset)) return { error: '收入统计快捷范围不支持' }

  const now = resolveRevenueNow(context)
  const range = presetRevenueRange(preset, now)
  const fromParam = reqUrl.searchParams.get('from')
  const toParam = reqUrl.searchParams.get('to')

  if (fromParam != null) {
    const parsed = parseRevenueDate(fromParam, 'from')
    if (parsed.error) return parsed
    range.from = parsed.value
  }
  if (toParam != null) {
    const parsed = parseRevenueDate(toParam, 'to')
    if (parsed.error) return parsed
    range.to = parsed.value
  }
  if (range.from >= range.to) return { error: '收入统计开始时间必须早于结束时间' }

  const currency = normalizeRevenueCurrency(reqUrl.searchParams.get('currency'))
  if (currency.error) return currency

  return {
    options: {
      from: range.from,
      to: range.to,
      preset,
      currency: currency.value,
      now: now.toISOString(),
    },
  }
}

function extractSub2apiRedeemId(result) {
  const candidates = [
    result?.sub2api_redeem_id,
    result?.redeem_id,
    result?.id,
    result?.redeem_code?.id,
    result?.redeemCode?.id,
    result?.data?.redeem_code?.id,
  ]
  return String(candidates.find((candidate) => candidate != null && String(candidate).trim()) || '')
}

function isRedeemCodeConflict(error) {
  const message = String(error?.message || error?.error || '').toLowerCase()
  return message.includes('redeem code already used by another user') ||
    message.includes('redeem_code_conflict') ||
    message.includes('兑换码') && message.includes('其他用户') ||
    Number(error?.status) === 409 && message.includes('conflict')
}

function creditFailureMessage(error, secrets = []) {
  const message = redactSecrets(error?.message || error?.error || 'Sub2API 余额发放失败', secrets)
  if (isRedeemCodeConflict(error)) {
    return `高危：Sub2API 兑换码冲突，可能已被其他用户使用：${message}`
  }
  return message
}

function buildRechargeCreditNotes(order, note = '') {
  const cleanNote = String(note || '').trim()
  return cleanNote ? `工单充值 ${order.id} ${cleanNote}` : `工单充值 ${order.id}`
}

function buildRechargeReviewUrl(publicBasePath) {
  return `${publicBasePath || ''}/payments`
}

function notifyRechargeProofSubmitted(context, order, actor) {
  if (order.status !== 'submitted' || !context.pushPlusNotifier?.notifyRechargeSubmitted) return
  const payload = {
    order,
    actor: publicActor({ id: actor.id, name: actor.name, email: actor.email, role: actor.role }, context.secretValues),
    reviewUrl: buildRechargeReviewUrl(context.publicBasePath),
  }
  Promise.resolve()
    .then(() => context.pushPlusNotifier.notifyRechargeSubmitted(payload))
    .then((result) => {
      if (result?.ok === false) {
        context.logger.warn?.('PushPlus recharge notification failed', redactSecrets(result, context.secretValues))
      }
    })
    .catch((error) => {
      context.logger.warn?.('PushPlus recharge notification failed', {
        message: redactSecrets(error?.message || 'PushPlus 通知失败', context.secretValues),
      })
    })
}

async function creditRechargeOrder(context, actor, orderId, { approve = false, note = '' } = {}) {
  const { store } = context
  let currentResult = store.getRechargeOrder(actor, orderId)
  if (currentResult.error) return { responseStatus: currentResult.status || 404, result: currentResult }

  if (approve) {
    const approved = store.markRechargeApproved(actor, orderId, note)
    if (approved.error) return { responseStatus: approved.status || 400, result: approved }
    currentResult = approved
  } else if (currentResult.order.status !== 'credit_failed') {
    return { responseStatus: 400, result: { error: '当前充值订单状态不能执行此操作', status: 400 } }
  }

  const order = currentResult.order
  const attempt = Number(order.credit_attempt_count || 0) + 1
  const crediting = store.markRechargeCrediting(actor, orderId, {
    idempotency_key: idempotencyKeyForOrder(order.id, attempt),
  })
  if (crediting.error) return { responseStatus: crediting.status || 400, result: crediting }

  try {
    if (!context.sub2apiAdminClient?.createAndRedeemBalance) {
      throw Object.assign(new Error('Sub2API 管理充值客户端未配置'), { status: 500 })
    }
    const response = await context.sub2apiAdminClient.createAndRedeemBalance({
      orderId: order.id,
      userId: toPositiveSafeInteger(order.user_id, '用户 ID'),
      amount: order.credit_amount,
      notes: buildRechargeCreditNotes(order, note),
      attempt,
    })
    const result = assertValidSub2apiCreateAndRedeemResult(response)
    const credited = store.markRechargeCreditSuccess(actor, orderId, {
      sub2api_redeem_id: extractSub2apiRedeemId(result),
      result,
    })
    if (credited.error) return { responseStatus: credited.status || 400, result: credited }
    return { responseStatus: 200, result: credited }
  } catch (error) {
    const message = creditFailureMessage(error, context.secretValues)
    const failed = store.markRechargeCreditFailure(actor, orderId, { error: message })
    if (failed.error) {
      return { responseStatus: failed.status || statusFromError(error), result: failed }
    }
    return {
      responseStatus: isRedeemCodeConflict(error) ? 502 : statusFromError(error),
      result: { ...failed, error: message },
    }
  }
}

async function handleApi(req, res, reqUrl, context) {
  const actor = await authenticateRequest(req, reqUrl, context)
  const { store } = context
  const path = reqUrl.pathname

  if (req.method === 'GET' && path === '/api/events') {
    sendSseHeaders(res)
    writeSseEvent(res, 'ticket_event', { type: 'connected', user_id: actor.id, role: actor.role })

    const subscriber = { actor, res }
    context.sseSubscribers.add(subscriber)
    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n')
    }, 25000)
    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      context.sseSubscribers.delete(subscriber)
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
    return
  }

  if (req.method === 'GET' && path === '/api/session') {
    sendJSON(res, 200, {
      user: publicActor(actor.raw, context.secretValues),
      user_id: actor.id,
      user_name: redactSecrets(actor.name, context.secretValues),
      user_email: redactSecrets(actor.email, context.secretValues),
      role: actor.role,
      is_admin: actor.role === 'admin',
    })
    return
  }

  if (req.method === 'GET' && path === '/api/admin/summary') {
    if (actor.role !== 'admin') {
      sendJSON(res, 403, { error: '只有管理员可以查看统计' })
      return
    }
    sendJSON(res, 200, { summary: store.adminSummary() })
    return
  }

  if (req.method === 'GET' && path === '/api/admin/revenue/stats') {
    if (actor.role !== 'admin') {
      sendJSON(res, 403, { error: '只有管理员可以查看收入统计' })
      return
    }
    const normalized = normalizeRevenueStatsQuery(reqUrl, context)
    if (normalized.error) {
      sendJSON(res, 400, { error: normalized.error })
      return
    }
    sendJSON(res, 200, store.getRevenueStatistics(normalized.options))
    return
  }

  const adminRechargePlanMatch = path.match(/^\/api\/admin\/recharge\/plans(?:\/([^/]+)(?:\/(enable|disable|qr))?)?$/)
  if (adminRechargePlanMatch) {
    if (actor.role !== 'admin') {
      sendJSON(res, 403, { error: '只有管理员可以操作充值方案' })
      return
    }

    const [, planId, action] = adminRechargePlanMatch
    if (!planId && req.method === 'GET') {
      const includeDisabled = ['1', 'true', 'yes'].includes(String(reqUrl.searchParams.get('include_disabled') || '').toLowerCase())
      sendJSON(res, 200, store.listRechargePlans({ actor, includeDisabled }))
      return
    }

    if (!planId && req.method === 'POST') {
      const body = await readBody(req, REPLY_MAX_BODY_SIZE)
      const normalized = normalizeRechargePlanBody(body, { maxQrBytes: context.rechargeConfig.qrImageMaxBytes })
      if (normalized.error) {
        sendJSON(res, 400, { error: normalized.error })
        return
      }
      const result = store.createRechargePlan(actor, normalized.input)
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      context.publishRechargeEvent(createRechargeEvent('plan_created', {
        plan_id: result.plan.id,
        status: result.plan.enabled ? 'enabled' : 'disabled',
        enabled: result.plan.enabled,
      }, actor))
      sendJSON(res, 201, result)
      return
    }

    if (planId && !action && req.method === 'PATCH') {
      const body = await readBody(req, REPLY_MAX_BODY_SIZE)
      const normalized = normalizeRechargePlanBody(body, { partial: true, maxQrBytes: context.rechargeConfig.qrImageMaxBytes })
      if (normalized.error) {
        sendJSON(res, 400, { error: normalized.error })
        return
      }
      const result = store.updateRechargePlan(actor, planId, normalized.input)
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      context.publishRechargeEvent(createRechargeEvent('plan_updated', {
        plan_id: result.plan.id,
        status: result.plan.enabled ? 'enabled' : 'disabled',
        enabled: result.plan.enabled,
      }, actor))
      sendJSON(res, 200, result)
      return
    }

    if (planId && (action === 'enable' || action === 'disable') && req.method === 'POST') {
      const result = store.setRechargePlanEnabled(actor, planId, action === 'enable')
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      context.publishRechargeEvent(createRechargeEvent(action === 'enable' ? 'plan_enabled' : 'plan_disabled', {
        plan_id: result.plan.id,
        status: result.plan.enabled ? 'enabled' : 'disabled',
        enabled: result.plan.enabled,
      }, actor))
      sendJSON(res, 200, result)
      return
    }

    if (planId && action === 'qr' && req.method === 'GET') {
      const result = store.getRechargePlanQrImage(actor, planId)
      if (result.error) {
        sendJSON(res, result.status || 404, { error: result.error })
        return
      }
      sendBuffer(res, 200, result.content, {
        'Content-Type': result.mime_type,
        'Cache-Control': 'private, max-age=3600',
      })
      return
    }
  }

  const adminRechargeOrderMatch = path.match(/^\/api\/admin\/recharge\/orders(?:\/([^/]+)(?:\/(approve|reject|retry-credit))?)?$/)
  if (adminRechargeOrderMatch) {
    if (actor.role !== 'admin') {
      sendJSON(res, 403, { error: '只有管理员可以审核充值订单' })
      return
    }

    const [, orderId, action] = adminRechargeOrderMatch
    if (!orderId && req.method === 'GET') {
      sendJSON(res, 200, store.listRechargeOrders(actor, queryObject(reqUrl)))
      return
    }

    if (orderId && !action && req.method === 'GET') {
      const result = store.getRechargeOrder(actor, orderId)
      if (result.error) {
        sendJSON(res, result.status || 404, { error: result.error })
        return
      }
      sendJSON(res, 200, result)
      return
    }

    if (orderId && !action && req.method === 'DELETE') {
      const current = store.getRechargeOrder(actor, orderId)
      const result = store.deleteRechargeOrder(actor, orderId)
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      if (current.order) {
        context.publishRechargeEvent(createRechargeEvent('order_deleted', {
          order_id: current.order.id,
          plan_id: current.order.plan_id,
          user_id: current.order.user_id,
          status: current.order.status,
        }, actor))
      }
      sendJSON(res, 200, result)
      return
    }

    if (orderId && action === 'approve' && req.method === 'POST') {
      const body = await readBody(req)
      const keyError = rejectUnexpectedKeys(body, new Set(['note']), '审核通过只能提交备注')
      if (keyError) {
        sendJSON(res, 400, keyError)
        return
      }
      const { responseStatus, result } = await creditRechargeOrder(context, actor, orderId, {
        approve: true,
        note: body.note,
      })
      if (result.order) {
        context.publishRechargeEvent(createRechargeEvent(rechargeCreditEventType(result.order), {
          order_id: result.order.id,
          plan_id: result.order.plan_id,
          user_id: result.order.user_id,
          status: result.order.status,
        }, actor))
      }
      sendJSON(res, responseStatus, result)
      return
    }

    if (orderId && action === 'reject' && req.method === 'POST') {
      const body = await readBody(req)
      const keyError = rejectUnexpectedKeys(body, new Set(['reason']), '拒绝充值只能提交拒绝原因')
      if (keyError) {
        sendJSON(res, 400, keyError)
        return
      }
      const result = store.rejectRechargeOrder(actor, orderId, body.reason)
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      context.publishRechargeEvent(createRechargeEvent('rejected', {
        order_id: result.order.id,
        plan_id: result.order.plan_id,
        user_id: result.order.user_id,
        status: result.order.status,
      }, actor))
      sendJSON(res, 200, result)
      return
    }

    if (orderId && action === 'retry-credit' && req.method === 'POST') {
      const body = await readBody(req)
      const keyError = rejectUnexpectedKeys(body, new Set(['note']), '重试发放只能提交备注')
      if (keyError) {
        sendJSON(res, 400, keyError)
        return
      }
      const { responseStatus, result } = await creditRechargeOrder(context, actor, orderId, {
        note: body.note,
      })
      if (result.order) {
        context.publishRechargeEvent(createRechargeEvent(rechargeCreditEventType(result.order), {
          order_id: result.order.id,
          plan_id: result.order.plan_id,
          user_id: result.order.user_id,
          status: result.order.status,
        }, actor))
      }
      sendJSON(res, responseStatus, result)
      return
    }
  }

  if (req.method === 'GET' && path === '/api/recharge/plans') {
    const result = store.listRechargePlans({ actor, includeDisabled: false })
    sendJSON(res, 200, {
      plans: result.plans.map(publicRechargePlan),
      total: result.total,
    })
    return
  }

  const rechargePlanQrMatch = path.match(/^\/api\/recharge\/plans\/([^/]+)\/qr$/)
  if (rechargePlanQrMatch && req.method === 'GET') {
    const [, planId] = rechargePlanQrMatch
    const result = store.getRechargePlanQrImage(actor, planId)
    if (result.error) {
      sendJSON(res, result.status || 404, { error: result.error })
      return
    }
    sendBuffer(res, 200, result.content, {
      'Content-Type': result.mime_type,
      'Cache-Control': 'private, max-age=3600',
    })
    return
  }

  if (req.method === 'GET' && path === '/api/recharge/orders') {
    sendJSON(res, 200, publicRechargeOrderResult(store.listRechargeOrders(actor, queryObject(reqUrl))))
    return
  }

  if (req.method === 'POST' && path === '/api/recharge/orders') {
    const body = await readBody(req)
    const keyError = rejectUnexpectedKeys(body, new Set(['plan_id']), '充值订单只能提交方案 ID')
    if (keyError) {
      sendJSON(res, 400, keyError)
      return
    }
    const planId = String(body.plan_id || '').trim()
    if (!planId) {
      sendJSON(res, 400, { error: '请选择充值方案' })
      return
    }
    const result = store.createRechargeOrder(actor, planId)
    if (result.error) {
      sendJSON(res, result.status || 400, { error: result.error })
      return
    }
    context.publishRechargeEvent(createRechargeEvent('order_created', {
      order_id: result.order.id,
      plan_id: result.order.plan_id,
      user_id: result.order.user_id,
      status: result.order.status,
    }, actor))
    sendJSON(res, 201, {
      order: publicRechargeOrder(result.order),
      qr_url: `/api/recharge/plans/${result.order.plan_id}/qr`,
    })
    return
  }

  const rechargeOrderMatch = path.match(/^\/api\/recharge\/orders\/([^/]+)(?:\/(proof))?$/)
  if (rechargeOrderMatch) {
    const [, orderId, action] = rechargeOrderMatch

    if (req.method === 'GET' && !action) {
      const result = store.getRechargeOrder(actor, orderId)
      if (result.error) {
        sendJSON(res, result.status || 404, { error: result.error })
        return
      }
      sendJSON(res, 200, publicRechargeOrderResult(result))
      return
    }

    if (req.method === 'DELETE' && !action) {
      const current = store.getRechargeOrder(actor, orderId)
      const result = store.deleteRechargeOrder(actor, orderId)
      if (result.error) {
        sendJSON(res, result.status || 404, { error: result.error })
        return
      }
      if (current.order) {
        context.publishRechargeEvent(createRechargeEvent('order_deleted', {
          order_id: current.order.id,
          plan_id: current.order.plan_id,
          user_id: current.order.user_id,
          status: current.order.status,
        }, actor))
      }
      sendJSON(res, 200, result)
      return
    }

    if (action === 'proof' && req.method === 'POST') {
      const body = await readBody(req, REPLY_MAX_BODY_SIZE)
      const keyError = rejectUnexpectedKeys(body, new Set(['payment_reference', 'proof_image']), '付款凭证只能提交截图和可选流水号')
      if (keyError) {
        sendJSON(res, 400, keyError)
        return
      }
      const imageResult = normalizeRechargeProofImage(body.proof_image, context.rechargeConfig.proofImageMaxBytes || MAX_IMAGE_BYTES)
      if (imageResult.error) {
        sendJSON(res, 400, { error: imageResult.error })
        return
      }
      const result = store.attachRechargeProof(actor, orderId, {
        payment_reference: body.payment_reference,
        proof: imageResult.image,
      })
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      context.publishRechargeEvent(createRechargeEvent('submitted', {
        order_id: result.order.id,
        plan_id: result.order.plan_id,
        user_id: result.order.user_id,
        status: result.order.status,
      }, actor))
      notifyRechargeProofSubmitted(context, result.order, actor)
      sendJSON(res, 200, publicRechargeOrderResult(result))
      return
    }

    if (action === 'proof' && req.method === 'GET') {
      const result = store.getRechargeProofImage(actor, orderId)
      if (result.error) {
        sendJSON(res, result.status || 404, { error: result.error })
        return
      }
      sendBuffer(res, 200, result.content, {
        'Content-Type': result.mime_type,
        'Cache-Control': 'private, max-age=3600',
      })
      return
    }
  }

  if (req.method === 'GET' && path === '/api/tickets') {
    sendJSON(res, 200, store.listTickets(actor, queryObject(reqUrl)))
    return
  }

  if (req.method === 'POST' && path === '/api/tickets') {
    const body = await readBody(req)
    const result = store.createTicket(actor, body)
    if (result.error) {
      sendJSON(res, 400, { error: result.error })
      return
    }
    context.publishTicketEvent(createTicketEvent('ticket_created', result.ticket, actor))
    sendJSON(res, 201, result)
    return
  }

  const imageMatch = path.match(/^\/api\/tickets\/([^/]+)\/images\/([^/]+)$/)
  if (imageMatch && req.method === 'GET') {
    const [, ticketId, imageId] = imageMatch
    const result = store.getImageContent(ticketId, imageId, actor)
    if (result.error) {
      sendJSON(res, result.status || 404, result.expired ? { error: result.error, expired: true } : { error: result.error })
      return
    }
    sendBuffer(res, 200, result.content, {
      'Content-Type': result.mime_type,
      'Cache-Control': 'private, max-age=3600',
    })
    return
  }

  const match = path.match(/^\/api\/tickets\/([^/]+)(?:\/(messages|status))?$/)
  if (match) {
    const [, ticketId, action] = match
    if (req.method === 'GET' && !action) {
      const ticket = store.getTicket(ticketId, actor)
      if (!ticket) {
        sendJSON(res, 404, { error: '工单不存在' })
        return
      }
      sendJSON(res, 200, { ticket })
      return
    }

    if (req.method === 'POST' && action === 'messages') {
      const body = await readBody(req, REPLY_MAX_BODY_SIZE)
      const imageResult = normalizeReplyImages(body.images)
      if (imageResult.error) {
        sendJSON(res, 400, { error: imageResult.error })
        return
      }
      const result = store.addMessage(ticketId, actor, body.body ?? body.content, imageResult.images)
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      context.publishTicketEvent(createTicketEvent('message_added', result.ticket, actor))
      sendJSON(res, 200, result)
      return
    }

    if (req.method === 'PATCH' && action === 'status') {
      const body = await readBody(req)
      const result = store.updateStatus(ticketId, actor, String(body.status || ''))
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      context.publishTicketEvent(createTicketEvent('status_updated', result.ticket, actor))
      sendJSON(res, 200, result)
      return
    }

    if (req.method === 'DELETE' && !action) {
      const ticket = store.getTicket(ticketId, actor)
      const result = store.deleteTicket(ticketId, actor)
      if (result.error) {
        sendJSON(res, result.status || 400, { error: result.error })
        return
      }
      if (ticket) context.publishTicketEvent(createDeletedTicketEvent(ticket, actor))
      sendJSON(res, 200, result)
      return
    }
  }

  sendJSON(res, 404, { error: '接口不存在' })
}

function serveStatic(res, reqUrl, publicDir) {
  const staticAliases = new Map([
    ['/', '/index.html'],
    ['/tickets', '/tickets.html'],
    ['/tickets/styles.css', '/styles.css'],
    ['/tickets/tickets.js', '/tickets.js'],
    ['/tickets/shared.js', '/shared.js'],
    ['/payments', '/payments.html'],
    ['/payments/styles.css', '/styles.css'],
    ['/payments/payments.js', '/payments.js'],
    ['/payments/shared.js', '/shared.js'],
    ['/revenue', '/revenue.html'],
    ['/revenue/styles.css', '/styles.css'],
    ['/revenue/revenue.js', '/revenue.js'],
    ['/revenue/shared.js', '/shared.js'],
  ])
  const requestedPath = staticAliases.get(reqUrl.pathname) || reqUrl.pathname
  const resolved = normalize(resolve(publicDir, `.${requestedPath}`))
  if (!resolved.startsWith(publicDir)) {
    send(res, 403, 'Forbidden')
    return
  }

  const filePath = existsSync(resolved) ? resolved : resolve(publicDir, 'index.html')
  const ext = extname(filePath)
  res.writeHead(200, {
    'Content-Type': mimeTypes[ext] || 'application/octet-stream',
    'X-Frame-Options': 'ALLOWALL',
    'Content-Security-Policy': 'frame-ancestors *',
  })
  createReadStream(filePath).pipe(res)
}

function redirectToPublicBaseTickets(res, reqUrl, publicBasePath) {
  const location = `${publicBasePath}/tickets${reqUrl.search}`
  res.writeHead(302, {
    Location: location,
    'X-Frame-Options': 'ALLOWALL',
    'Content-Security-Policy': 'frame-ancestors *',
  })
  res.end()
}

export function createHandler(options) {
  const sseSubscribers = new Set()
  const publicBasePath = normalizePublicBasePath(options.publicBasePath)
  const context = {
    store: options.store,
    publicDir: options.publicDir,
    sub2apiBaseUrl: options.sub2apiBaseUrl,
    rechargeConfig: options.rechargeConfig || {},
    sub2apiAdminClient: options.sub2apiAdminClient || null,
    pushPlusNotifier: options.pushPlusNotifier || null,
    logger: options.logger || console,
    fetchImpl: options.fetchImpl || fetch,
    revenueStatsNow: options.revenueStatsNow,
    publicBasePath,
    sseSubscribers,
    secretValues: [
      options.rechargeConfig?.adminApiKey,
      options.pushPlusConfig?.token,
      options.pushPlusToken,
      process.env.SUB2API_ADMIN_API_KEY,
      process.env.PUSHPLUS_TOKEN,
    ].filter(Boolean),
    publishTicketEvent(event) {
      for (const subscriber of sseSubscribers) {
        if (!shouldReceiveEvent(subscriber.actor, event)) continue
        writeSseEvent(subscriber.res, 'ticket_event', event)
      }
    },
    publishRechargeEvent(event) {
      for (const subscriber of sseSubscribers) {
        if (!shouldReceiveRechargeEvent(subscriber.actor, event)) continue
        writeSseEvent(subscriber.res, 'recharge_event', event)
      }
    },
  }

  return async function handleRequest(req, res) {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    if (context.publicBasePath && reqUrl.pathname === context.publicBasePath) {
      redirectToPublicBaseTickets(res, reqUrl, context.publicBasePath)
      return
    }
    const routeUrl = stripPublicBasePath(reqUrl, context.publicBasePath)
    try {
      if (routeUrl.pathname.startsWith('/api/')) {
        await handleApi(req, res, routeUrl, context)
        return
      }
      serveStatic(res, routeUrl, context.publicDir)
    } catch (error) {
      const message = redactSecrets(error.message || '服务器错误', context.secretValues)
      sendJSON(res, statusFromError(error), { error: message })
    }
  }
}

export function createTicketServer(options) {
  return createServer(createHandler(options))
}
