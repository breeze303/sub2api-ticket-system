import { redactSecrets } from './sub2apiAdminClient.js'

export const PUSHPLUS_SEND_URL = 'https://www.pushplus.plus/send'

const DEFAULT_CHANNEL = 'wechat'
const DEFAULT_TEMPLATE = 'markdown'
const SUCCESS_CODE = 200
const TRUTHY_VALUES = new Set(['1', 'true', 'yes', 'on'])
const SUPPORTED_CHANNELS = new Set(['wechat', 'webhook', 'cp', 'mail', 'sms'])
const SUPPORTED_TEMPLATES = new Set(['html', 'txt', 'json', 'markdown', 'cloudMonitor'])
const PUSHPLUS_CODE_LABELS = new Map([
  [900, 'account_limited'],
  [903, 'invalid_token'],
  [905, 'account_unverified'],
])

function cleanString(value) {
  return String(value || '').trim()
}

function enabledFromEnv(value) {
  return TRUTHY_VALUES.has(cleanString(value).toLowerCase())
}

function cleanChoice(value, supported, fallback) {
  const normalized = cleanString(value)
  return supported.has(normalized) ? normalized : fallback
}

function redactedMessage(message, token) {
  return redactSecrets(message || 'PushPlus 通知失败', [token])
}

function pushPlusFailure(code, message, token) {
  return {
    ok: false,
    skipped: false,
    code,
    message: redactedMessage(message || `PushPlus 返回错误码 ${code}`, token),
    shortCode: PUSHPLUS_CODE_LABELS.get(code) || 'pushplus_rejected',
  }
}

async function readPushPlusJson(response, token) {
  const text = await response.text()
  try {
    return text.trim() ? JSON.parse(text) : null
  } catch {
    return {
      ok: false,
      skipped: false,
      message: redactedMessage('PushPlus 响应 JSON 格式无效', token),
      shortCode: 'invalid_json',
    }
  }
}

function stringifyAmount(order) {
  const currency = cleanString(order.currency)
  const amount = order.amount ?? order.payment_amount ?? order.credit_amount ?? ''
  return `${amount}${currency ? ` ${currency}` : ''}`.trim() || '未提供'
}

function valueOrFallback(value) {
  return cleanString(value) || '未提供'
}

function joinUrl(baseUrl, path) {
  const normalizedBaseUrl = cleanString(baseUrl)
  const normalizedPath = cleanString(path)
  if (!normalizedBaseUrl) return normalizedPath
  if (!normalizedPath) return ''
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(normalizedPath)) return normalizedPath
  return `${normalizedBaseUrl.replace(/\/+$/, '')}/${normalizedPath.replace(/^\/+/, '')}`
}

export function parsePushPlusConfig(env = process.env) {
  return {
    enabled: enabledFromEnv(env.PUSHPLUS_ENABLED),
    token: cleanString(env.PUSHPLUS_TOKEN),
    topic: cleanString(env.PUSHPLUS_TOPIC),
    channel: cleanChoice(env.PUSHPLUS_CHANNEL, SUPPORTED_CHANNELS, DEFAULT_CHANNEL),
    template: cleanChoice(env.PUSHPLUS_TEMPLATE, SUPPORTED_TEMPLATES, DEFAULT_TEMPLATE),
  }
}

export function buildRechargeSubmittedPushPlusTitle(payload = {}) {
  const orderId = valueOrFallback(payload.order?.id || payload.order_id)
  return `充值订单待审核：${orderId}`
}

export function buildRechargeSubmittedPushPlusContent(payload = {}) {
  const order = payload.order || payload
  const lines = [
    `## 充值订单待审核`,
    `- 订单 ID：${valueOrFallback(order.id || payload.order_id)}`,
    `- 用户 ID：${valueOrFallback(order.user_id || payload.user_id)}`,
    `- 用户名：${valueOrFallback(order.user_name || payload.user_name)}`,
    `- 套餐：${valueOrFallback(order.plan_title || payload.plan_title || order.plan_id || payload.plan_id)}`,
    `- 金额：${stringifyAmount(order)}`,
    `- 支付流水号：${valueOrFallback(order.payment_reference || payload.payment_reference)}`,
  ]
  const reviewUrl = cleanString(payload.reviewUrl || payload.review_url)
  const sub2apiBaseUrl = cleanString(payload.sub2apiBaseUrl || payload.sub2api_base_url)
  const reviewEntryUrl = joinUrl(sub2apiBaseUrl, reviewUrl)
  if (reviewEntryUrl) lines.push(`- 审核入口：${reviewEntryUrl}`)
  lines.push('', '请在后台审核该充值订单。')
  return lines.join('\n')
}

export function createPushPlusNotifier({ config = parsePushPlusConfig(), sub2apiBaseUrl = '', fetchImpl = fetch, logger = console } = {}) {
  const pushPlusConfig = {
    ...parsePushPlusConfig({}),
    ...config,
    token: cleanString(config.token),
    topic: cleanString(config.topic),
    channel: cleanChoice(config.channel, SUPPORTED_CHANNELS, DEFAULT_CHANNEL),
    template: cleanChoice(config.template, SUPPORTED_TEMPLATES, DEFAULT_TEMPLATE),
  }
  const configuredSub2apiBaseUrl = cleanString(sub2apiBaseUrl)

  return {
    async notifyRechargeSubmitted(payload = {}) {
      if (!pushPlusConfig.enabled) {
        return {
          ok: true,
          skipped: true,
          shortCode: 'disabled',
          message: 'PushPlus 通知未启用',
        }
      }
      if (!pushPlusConfig.token) {
        return {
          ok: true,
          skipped: true,
          shortCode: 'missing_token',
          message: 'PushPlus Token 未配置，跳过通知',
        }
      }

      const body = {
        token: pushPlusConfig.token,
        title: buildRechargeSubmittedPushPlusTitle(payload),
        content: buildRechargeSubmittedPushPlusContent({
          ...payload,
          sub2apiBaseUrl: payload.sub2apiBaseUrl || payload.sub2api_base_url || configuredSub2apiBaseUrl,
        }),
        template: pushPlusConfig.template,
        channel: pushPlusConfig.channel,
      }
      if (pushPlusConfig.topic) body.topic = pushPlusConfig.topic

      try {
        const response = await fetchImpl(PUSHPLUS_SEND_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const payloadJson = await readPushPlusJson(response, pushPlusConfig.token)
        if (payloadJson?.shortCode === 'invalid_json') return payloadJson
        if (!response.ok) {
          const message = payloadJson?.msg || payloadJson?.message || `PushPlus 请求失败：HTTP ${response.status}`
          return {
            ok: false,
            skipped: false,
            code: payloadJson?.code,
            message: redactedMessage(message, pushPlusConfig.token),
            shortCode: 'http_error',
          }
        }
        if (payloadJson?.code !== SUCCESS_CODE) {
          return pushPlusFailure(payloadJson?.code, payloadJson?.msg || payloadJson?.message, pushPlusConfig.token)
        }
        const result = {
          ok: true,
          skipped: false,
          code: SUCCESS_CODE,
          message: redactedMessage(payloadJson.msg || payloadJson.message || 'PushPlus 已接受通知', pushPlusConfig.token),
          shortCode: 'accepted',
        }
        logger.info?.('PushPlus recharge notification accepted', { code: result.code, shortCode: result.shortCode })
        return result
      } catch (error) {
        const result = {
          ok: false,
          skipped: false,
          message: redactedMessage(error?.message || 'PushPlus 通知请求失败', pushPlusConfig.token),
          shortCode: 'fetch_error',
        }
        logger.warn?.('PushPlus recharge notification failed', result)
        return result
      }
    },
  }
}
