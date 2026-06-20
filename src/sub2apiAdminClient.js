const DEFAULT_CREDIT_ENDPOINT = '/api/v1/admin/redeem-codes/create-and-redeem'
const SECRET_KEY_PATTERN = /(?:api[_-]?key|authorization|token|secret|password|x-api-key)/i
const SECRET_VALUE_PATTERN = /admin-[0-9a-zA-Z_-]+|SUB2API_ADMIN_API_KEY|x-api-key/gi

function cleanBaseURL(value) {
  return String(value || '').replace(/\/+$/, '')
}

function chineseFieldName(fieldName) {
  if (fieldName === 'user_id' || fieldName === '用户 ID') return '用户 ID'
  if (fieldName === 'amount' || fieldName === '充值金额') return '充值金额'
  return fieldName
}

export function toPositiveSafeInteger(value, fieldName = '值') {
  const label = chineseFieldName(fieldName)
  const input = typeof value === 'number' ? String(value) : String(value || '').trim()
  if (!/^[1-9]\d*$/.test(input)) {
    throw Object.assign(new Error(`${label} 必须是正整数`), { status: 400 })
  }
  const parsed = Number(input)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw Object.assign(new Error(`${label} 必须是正整数`), { status: 400 })
  }
  return parsed
}

function toPositiveNumber(value, fieldName = '充值金额') {
  const label = chineseFieldName(fieldName)
  const parsed = typeof value === 'number' ? value : Number(String(value || '').trim())
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw Object.assign(new Error(`${label}必须是正数`), { status: 400 })
  }
  return parsed
}

function stableOrderSegment(orderId) {
  const normalized = String(orderId || '').trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
  if (!normalized) {
    throw Object.assign(new Error('充值订单 ID 不能为空'), { status: 400 })
  }
  return normalized.slice(0, 112)
}

function normalizeAttempt(attempt) {
  if (attempt == null || attempt === '') return 1
  return toPositiveSafeInteger(attempt, '重试次数')
}

export function redeemCodeForOrder(orderId) {
  return `ticket_recharge_${stableOrderSegment(orderId)}`.slice(0, 128)
}

export function idempotencyKeyForOrder(orderId, attempt) {
  return `${redeemCodeForOrder(orderId)}_attempt_${normalizeAttempt(attempt)}`.slice(0, 180)
}

export function redactSecrets(value, extraSecrets = []) {
  const secretValues = extraSecrets.map((entry) => String(entry || '').trim()).filter(Boolean)
  const redactText = (input) => {
    let output = String(input)
    for (const secret of secretValues) {
      output = output.split(secret).join('[已隐藏]')
    }
    return output.replace(SECRET_VALUE_PATTERN, '[已隐藏]')
  }

  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map((entry) => redactSecrets(entry, secretValues))
  if (!value || typeof value !== 'object') return value

  const output = {}
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      continue
    }
    output[key] = redactSecrets(entry, secretValues)
  }
  return output
}

export function normalizeSub2apiPayload(payload) {
  if (payload && typeof payload === 'object' && 'code' in payload) {
    if (payload.code !== 0) {
      throw Object.assign(new Error(payload.message || 'Sub2API 管理接口请求失败'), { status: 502 })
    }
    return payload.data
  }
  return payload
}

function hasText(value) {
  return value != null && String(value).trim() !== ''
}

function hasRedeemCode(value) {
  if (hasText(value) && typeof value !== 'object') return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.keys(value).length > 0 && (
    hasText(value.id) ||
    hasText(value.code) ||
    hasText(value.redeem_id) ||
    hasText(value.redeem_code_id)
  )
}

export function assertValidSub2apiCreateAndRedeemResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw Object.assign(new Error('Sub2API 管理接口未返回有效兑换码结果'), { status: 502 })
  }

  const candidates = [
    result.sub2api_redeem_id,
    result.redeem_id,
    result.redeem_code_id,
    result.redeemCodeId,
    result.id,
    result.redeem_code,
    result.redeemCode,
    result.data?.redeem_id,
    result.data?.redeem_code_id,
    result.data?.redeemCodeId,
    result.data?.id,
    result.data?.redeem_code,
    result.data?.redeemCode,
  ]
  if (candidates.some(hasRedeemCode)) return result

  throw Object.assign(new Error('Sub2API 管理接口未返回有效兑换码结果'), { status: 502 })
}

async function parseJsonResponse(response) {
  const text = await response.text()
  if (!text.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error('Sub2API 管理接口响应 JSON 格式无效'), { status: 502 })
  }
}

export function createSub2apiAdminClient(options = {}) {
  const baseURL = cleanBaseURL(options.baseURL || options.sub2apiBaseUrl)
  const adminApiKey = String(options.adminApiKey || '').trim()
  const fetchImpl = options.fetchImpl || fetch
  const creditEndpoint = String(options.creditEndpoint || DEFAULT_CREDIT_ENDPOINT)

  return {
    async createAndRedeemBalance({ orderId, userId, amount, notes = '', attempt = 1 } = {}) {
      if (!adminApiKey) {
        throw Object.assign(new Error('Sub2API 管理员 API Key 未配置，无法完成充值审核'), { status: 500 })
      }
      if (!baseURL) {
        throw Object.assign(new Error('服务未配置 SUB2API_BASE_URL，无法完成充值审核'), { status: 500 })
      }

      const numericUserId = toPositiveSafeInteger(userId, '用户 ID')
      const numericAmount = toPositiveNumber(amount, '充值金额')
      const endpoint = `${baseURL}${creditEndpoint.startsWith('/') ? creditEndpoint : `/${creditEndpoint}`}`
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'x-api-key': adminApiKey,
          'Idempotency-Key': idempotencyKeyForOrder(orderId, attempt),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code: redeemCodeForOrder(orderId),
          type: 'balance',
          value: numericAmount,
          user_id: numericUserId,
          notes: String(notes || ''),
        }),
      })

      const payload = await parseJsonResponse(response)
      try {
        if (!response.ok) {
          const message = payload?.message || payload?.error || `Sub2API 管理接口请求失败：HTTP ${response.status}`
          throw Object.assign(new Error(message), { status: 502 })
        }
        return assertValidSub2apiCreateAndRedeemResult(normalizeSub2apiPayload(payload))
      } catch (error) {
        const message = redactSecrets(error.message || 'Sub2API 管理接口请求失败', [adminApiKey])
        throw Object.assign(new Error(message), { status: error.status || 502 })
      }
    },
  }
}

export function parseRechargeConfig(env = process.env) {
  const enabledValue = String(env.MANUAL_RECHARGE_ENABLED || 'false').trim().toLowerCase()
  const enabled = ['1', 'true', 'yes', 'on'].includes(enabledValue)
  const proofImageMaxBytes = toPositiveSafeInteger(env.MANUAL_RECHARGE_PROOF_IMAGE_MAX_BYTES || String(10 * 1024 * 1024), '凭证图片大小')
  const qrImageMaxBytes = toPositiveSafeInteger(env.MANUAL_RECHARGE_QR_IMAGE_MAX_BYTES || String(2 * 1024 * 1024), '收款码图片大小')
  const creditEndpoint = String(env.MANUAL_RECHARGE_CREDIT_ENDPOINT || DEFAULT_CREDIT_ENDPOINT).trim() || DEFAULT_CREDIT_ENDPOINT

  return {
    enabled,
    proofImageMaxBytes,
    qrImageMaxBytes,
    creditEndpoint,
    adminApiKey: String(env.SUB2API_ADMIN_API_KEY || '').trim(),
  }
}
