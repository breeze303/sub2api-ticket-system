import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TicketStore } from './src/ticketStore.js'
import { createTicketServer } from './src/ticketServer.js'
import { createSub2apiAdminClient, parseRechargeConfig } from './src/sub2apiAdminClient.js'
import { createPushPlusNotifier, parsePushPlusConfig } from './src/pushPlusNotifier.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const publicDir = resolve(__dirname, 'public')
const dataDir = resolve(__dirname, 'data')
const dbFile = join(dataDir, 'tickets.sqlite')
const legacyJsonFile = join(dataDir, 'tickets.json')
const port = Number(process.env.PORT || 8787)
const host = process.env.HOST || '127.0.0.1'
const sub2apiBaseUrl = process.env.SUB2API_BASE_URL || ''
const publicBasePath = process.env.PUBLIC_BASE_PATH || ''
const rechargeConfig = parseRechargeConfig(process.env)
const pushPlusConfig = parsePushPlusConfig(process.env)
const sub2apiAdminClient = createSub2apiAdminClient({
  baseURL: sub2apiBaseUrl,
  adminApiKey: rechargeConfig.adminApiKey,
  creditEndpoint: rechargeConfig.creditEndpoint,
})
const pushPlusNotifier = createPushPlusNotifier({
  config: pushPlusConfig,
  sub2apiBaseUrl,
})

const store = new TicketStore(dbFile, {
  legacyJsonPath: legacyJsonFile,
})

const server = createTicketServer({
  store,
  publicDir,
  sub2apiBaseUrl,
  publicBasePath,
  rechargeConfig,
  sub2apiAdminClient,
  pushPlusConfig,
  pushPlusNotifier,
})

server.listen(port, host, () => {
  const origin = `http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`
  console.log(`Ticket system running at ${origin}`)
  console.log(`Using SQLite database at ${dbFile}`)
  if (!sub2apiBaseUrl) {
    console.warn('Warning: SUB2API_BASE_URL is not configured; API requests will fail auth until it is set.')
  }
  if (publicBasePath) {
    console.log(`Using public base path ${publicBasePath}`)
  }
  if (rechargeConfig.enabled && !rechargeConfig.adminApiKey) {
    console.warn('Warning: manual recharge is enabled but Sub2API admin API key is not configured; approvals will fail.')
  }
})
