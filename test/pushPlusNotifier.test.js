import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PUSHPLUS_SEND_URL,
  buildRechargeSubmittedPushPlusContent,
  createPushPlusNotifier,
  parsePushPlusConfig,
} from '../src/pushPlusNotifier.js'

const pushPlusToken = 'pushplus-token-for-tests'
const proofBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

function rechargePayload(overrides = {}) {
  return {
    order: {
      id: 'recharge_order_123',
      user_id: '42',
      user_name: 'alice',
      amount: 19.9,
      currency: 'CNY',
      plan_id: 'plan_basic',
      plan_title: '基础套餐',
      payment_reference: 'pay-ref-001',
      proof_image: {
        name: 'proof.png',
        type: 'image/png',
        data: proofBase64,
        content: proofBase64,
      },
    },
    reviewUrl: '/payments',
    sub2apiBaseUrl: 'https://api.sub2api.example',
    ...overrides,
  }
}

function buildLogger() {
  const entries = []
  return {
    entries,
    info: (...args) => entries.push(['info', ...args]),
    warn: (...args) => entries.push(['warn', ...args]),
    error: (...args) => entries.push(['error', ...args]),
  }
}

test('pushplus notifier parses disabled defaults and enabled config', () => {
  const defaults = parsePushPlusConfig({})
  assert.deepEqual(defaults, {
    enabled: false,
    token: '',
    topic: '',
    channel: 'wechat',
    template: 'markdown',
  })

  const configured = parsePushPlusConfig({
    PUSHPLUS_ENABLED: 'yes',
    PUSHPLUS_TOKEN: `  ${pushPlusToken}  `,
    PUSHPLUS_TOPIC: 'ops-team',
    PUSHPLUS_CHANNEL: 'webhook',
    PUSHPLUS_TEMPLATE: 'html',
  })
  assert.deepEqual(configured, {
    enabled: true,
    token: pushPlusToken,
    topic: 'ops-team',
    channel: 'webhook',
    template: 'html',
  })

  const unsupported = parsePushPlusConfig({
    PUSHPLUS_ENABLED: 'true',
    PUSHPLUS_TOKEN: pushPlusToken,
    PUSHPLUS_CHANNEL: 'smtp',
    PUSHPLUS_TEMPLATE: 'binary',
  })
  assert.equal(unsupported.channel, 'wechat')
  assert.equal(unsupported.template, 'markdown')
})

test('pushplus notifier skips disabled config and blank enabled token', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response('{}', { status: 200 })
  }

  const disabled = createPushPlusNotifier({
    config: parsePushPlusConfig({ PUSHPLUS_ENABLED: 'false', PUSHPLUS_TOKEN: pushPlusToken }),
    fetchImpl,
  })
  const disabledResult = await disabled.notifyRechargeSubmitted(rechargePayload())
  assert.deepEqual(disabledResult, {
    ok: true,
    skipped: true,
    shortCode: 'disabled',
    message: 'PushPlus 通知未启用',
  })

  const blankToken = createPushPlusNotifier({
    config: parsePushPlusConfig({ PUSHPLUS_ENABLED: 'true', PUSHPLUS_TOKEN: '   ' }),
    fetchImpl,
  })
  const blankTokenResult = await blankToken.notifyRechargeSubmitted(rechargePayload())
  assert.equal(blankTokenResult.ok, true)
  assert.equal(blankTokenResult.skipped, true)
  assert.equal(blankTokenResult.shortCode, 'missing_token')
  assert.equal(calls, 0)
})

test('pushplus notifier posts recharge review content without proof image data', async () => {
  const requests = []
  const logger = buildLogger()
  const notifier = createPushPlusNotifier({
    config: parsePushPlusConfig({
      PUSHPLUS_ENABLED: 'true',
      PUSHPLUS_TOKEN: pushPlusToken,
      PUSHPLUS_TOPIC: 'ops-team',
      PUSHPLUS_CHANNEL: 'wechat',
      PUSHPLUS_TEMPLATE: 'markdown',
    }),
    logger,
    fetchImpl: async (url, options) => {
      requests.push({
        url,
        method: options.method,
        headers: options.headers,
        body: JSON.parse(options.body),
      })
      return new Response(JSON.stringify({ code: 200, msg: '请求成功' }), { status: 200 })
    },
  })

  const result = await notifier.notifyRechargeSubmitted(rechargePayload())

  assert.deepEqual(result, {
    ok: true,
    skipped: false,
    code: 200,
    message: '请求成功',
    shortCode: 'accepted',
  })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, PUSHPLUS_SEND_URL)
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].headers['Content-Type'], 'application/json')
  assert.equal(requests[0].body.token, pushPlusToken)
  assert.equal(requests[0].body.title, '充值订单待审核：recharge_order_123')
  assert.equal(requests[0].body.topic, 'ops-team')
  assert.equal(requests[0].body.channel, 'wechat')
  assert.equal(requests[0].body.template, 'markdown')
  assert.match(requests[0].body.content, /recharge_order_123/)
  assert.match(requests[0].body.content, /pay-ref-001/)
  assert.match(requests[0].body.content, /审核入口：https:\/\/api\.sub2api\.example\/payments/)
  assert.doesNotMatch(requests[0].body.content, /Sub2API 地址：/)
  assert.doesNotMatch(requests[0].body.content, new RegExp(proofBase64))
  assert.doesNotMatch(JSON.stringify(logger.entries), new RegExp(pushPlusToken))
})

test('pushplus notifier returns structured failures for known pushplus codes', async () => {
  for (const [code, shortCode] of [[900, 'account_limited'], [903, 'invalid_token'], [905, 'account_unverified']]) {
    const notifier = createPushPlusNotifier({
      config: parsePushPlusConfig({ PUSHPLUS_ENABLED: 'true', PUSHPLUS_TOKEN: pushPlusToken }),
      fetchImpl: async () => new Response(JSON.stringify({ code, msg: `token ${pushPlusToken} failed` }), { status: 200 }),
    })

    const result = await notifier.notifyRechargeSubmitted(rechargePayload())
    assert.equal(result.ok, false)
    assert.equal(result.skipped, false)
    assert.equal(result.code, code)
    assert.equal(result.shortCode, shortCode)
    assert.equal(result.message.includes(pushPlusToken), false)
    assert.match(result.message, /\[已隐藏\]/)
  }
})

test('pushplus notifier treats http invalid json and thrown fetch as failures', async () => {
  const cases = [
    {
      shortCode: 'http_error',
      fetchImpl: async () => new Response(JSON.stringify({ code: 200, msg: `token ${pushPlusToken}` }), { status: 502 }),
    },
    {
      shortCode: 'invalid_json',
      fetchImpl: async () => new Response('not-json', { status: 200 }),
    },
    {
      shortCode: 'fetch_error',
      fetchImpl: async () => {
        throw new Error(`network failed ${pushPlusToken}`)
      },
    },
  ]

  for (const entry of cases) {
    const notifier = createPushPlusNotifier({
      config: parsePushPlusConfig({ PUSHPLUS_ENABLED: 'true', PUSHPLUS_TOKEN: pushPlusToken }),
      fetchImpl: entry.fetchImpl,
    })
    const result = await notifier.notifyRechargeSubmitted(rechargePayload())
    assert.equal(result.ok, false)
    assert.equal(result.skipped, false)
    assert.equal(result.shortCode, entry.shortCode)
    assert.equal(JSON.stringify(result).includes(pushPlusToken), false)
  }
})

test('pushplus content helper includes unique order information and omits proof content', () => {
  const content = buildRechargeSubmittedPushPlusContent(rechargePayload())
  assert.match(content, /recharge_order_123/)
  assert.match(content, /用户 ID：42/)
  assert.match(content, /基础套餐/)
  assert.match(content, /pay-ref-001/)
  assert.match(content, /审核入口：https:\/\/api\.sub2api\.example\/payments/)
  assert.doesNotMatch(content, /Sub2API 地址：/)
  assert.doesNotMatch(content, new RegExp(proofBase64))
  assert.doesNotMatch(content, /proof_image|content|data/)
})

test('pushplus content helper safely omits sub2api address when missing', () => {
  const content = buildRechargeSubmittedPushPlusContent(rechargePayload({ sub2apiBaseUrl: '   ' }))
  assert.doesNotMatch(content, /Sub2API 地址：/)
  assert.match(content, /审核入口：\/payments/)
})

test('pushplus content helper joins review path with base url safely', () => {
  const content = buildRechargeSubmittedPushPlusContent(rechargePayload({
    reviewUrl: 'payments',
    sub2apiBaseUrl: 'https://api.sub2api.example/',
  }))

  assert.match(content, /审核入口：https:\/\/api\.sub2api\.example\/payments/)
  assert.doesNotMatch(content, /https:\/\/api\.sub2api\.example\/\/payments/)
})
