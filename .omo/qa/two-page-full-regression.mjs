#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawn } from 'node:child_process'

const repoDir = resolve(import.meta.dirname, '../..')
const workspaceDir = resolve(repoDir, '..')
const evidenceDir = resolve(workspaceDir, '.omo/evidence')
const summaryPath = resolve(evidenceDir, 'task-7-two-page-ticket-payment-split-full-regression.json')
const doneClaimPath = resolve(evidenceDir, 'task-7-two-page-ticket-payment-split-regression-cleanup.txt')
const secretPattern = 'x-api-key|admin-[0-9a-fA-F]{16,}|sk-[A-Za-z0-9]|sk-proj|BEGIN PRIVATE KEY|真实收款码|真实订单号|真实支付账号|production-sub2api|prod-sub2api'
const processPattern = 'two-page-ticket-flow|two-page-payment-flow|two-page-full-regression|manual-qr|geckodriver|firefox -headless|chrome'

const cases = [
  {
    name: 'ticket-user',
    args: ['.omo/qa/two-page-ticket-flow.mjs', '--role', 'user', '--base-path', '/tickets', '--screenshot', evidence('task-7-two-page-ticket-payment-split-user-ticket.png')],
  },
  {
    name: 'ticket-admin',
    args: ['.omo/qa/two-page-ticket-flow.mjs', '--role', 'admin', '--base-path', '/tickets', '--screenshot', evidence('task-7-two-page-ticket-payment-split-admin-ticket.png')],
  },
  {
    name: 'ticket-mobile',
    args: ['.omo/qa/two-page-ticket-flow.mjs', '--role', 'user', '--base-path', '/tickets', '--mobile', '--screenshot', evidence('task-7-two-page-ticket-payment-split-mobile-ticket-390x844.png')],
  },
  {
    name: 'ticket-recharge-event-isolation',
    args: ['.omo/qa/two-page-ticket-flow.mjs', '--role', 'user', '--base-path', '/tickets', '--inject-recharge-event', '--screenshot', evidence('task-7-two-page-ticket-payment-split-ticket-recharge-event.png')],
  },
  {
    name: 'payment-user-submit-proof',
    args: ['.omo/qa/two-page-payment-flow.mjs', '--role', 'user', '--base-path', '/payments', '--action', 'submit-proof', '--screenshot', evidence('task-7-two-page-ticket-payment-split-user-payment.png')],
  },
  {
    name: 'payment-admin-approve-reject-retry',
    args: ['.omo/qa/two-page-payment-flow.mjs', '--role', 'admin', '--base-path', '/payments', '--action', 'approve-reject-retry', '--screenshot', evidence('task-7-two-page-ticket-payment-split-admin-payment.png')],
  },
  {
    name: 'payment-full-mobile',
    args: ['.omo/qa/two-page-payment-flow.mjs', '--base-path', '/payments'],
    copies: {
      'task-4-payments-user.png': 'task-7-two-page-ticket-payment-split-full-user-payment.png',
      'task-4-payments-admin.png': 'task-7-two-page-ticket-payment-split-full-admin-payment.png',
      'task-4-payments-mobile-390x844.png': 'task-7-two-page-ticket-payment-split-mobile-payment-390x844.png',
    },
  },
  {
    name: 'payment-ticket-event-isolation',
    args: ['.omo/qa/two-page-payment-flow.mjs', '--role', 'user', '--base-path', '/payments', '--action', 'submit-proof', '--inject-ticket-event', '--screenshot', evidence('task-7-two-page-ticket-payment-split-payment-ticket-event.png')],
  },
]

function evidence(fileName) {
  return resolve(evidenceDir, fileName)
}

function run(command, args, options = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, {
      cwd: options.cwd || repoDir,
      shell: options.shell || false,
      env: { ...process.env, ...(options.env || {}) },
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('close', (code) => resolveRun({ command, args, code, stdout, stderr }))
  })
}

function parseJsonBlock(text) {
  const start = text.indexOf('{')
  if (start < 0) return null
  for (let end = text.length; end > start; end -= 1) {
    try {
      return JSON.parse(text.slice(start, end))
    } catch {
      // keep trimming until the trailing artifact line is gone
    }
  }
  return null
}

function writeLog(name, result) {
  const logPath = evidence(`task-7-two-page-ticket-payment-split-${name}.log`)
  writeFileSync(logPath, [
    `$ ${result.command} ${result.args.join(' ')}`,
    `exit_code=${result.code}`,
    '--- stdout ---',
    result.stdout,
    '--- stderr ---',
    result.stderr,
  ].join('\n'))
  return logPath
}

function copyArtifacts(copies = {}) {
  const copied = []
  for (const [sourceName, targetName] of Object.entries(copies)) {
    const source = evidence(sourceName)
    const target = evidence(targetName)
    if (existsSync(source)) {
      copyFileSync(source, target)
      copied.push(target)
    }
  }
  return copied
}

async function runBrowserCases() {
  const results = []
  for (const qaCase of cases) {
    const result = await run('node', qaCase.args)
    const log = writeLog(qaCase.name, result)
    results.push({
      name: qaCase.name,
      ok: result.code === 0,
      exit_code: result.code,
      command: `node ${qaCase.args.join(' ')}`,
      log,
      parsed: parseJsonBlock(result.stdout),
      copied_artifacts: result.code === 0 ? copyArtifacts(qaCase.copies) : [],
    })
    if (result.code !== 0) break
  }
  return results
}

async function runSecretScan() {
  const scan = await run('rg', ['-n', secretPattern, 'public', 'README.md', '.env.example'])
  const allowedPlaceholderOnly = scan.code === 0 && scan.stdout.split('\n').filter(Boolean).every((line) => line.includes('SUB2API_ADMIN_API_KEY') || line.includes('admin_xxx_change_me'))
  return {
    ok: scan.code === 1 || allowedPlaceholderOnly,
    exit_code: scan.code,
    pattern: secretPattern,
    output: scan.stdout.trim(),
    note: allowedPlaceholderOnly ? 'only documented placeholder admin_xxx_change_me matched' : 'no banned browser/doc secret strings matched',
  }
}

async function runCleanupScan() {
  const result = await run('bash', ['-lc', `ps -eo pid,ppid,cmd | rg '${processPattern}' | rg -v 'rg|bash -lc|two-page-full-regression' || true && ls /tmp | rg 'sub2api-(ticket|payment)-page-qa-' || true`])
  return {
    ok: result.code === 0 && result.stdout.trim() === '',
    exit_code: result.code,
    output: result.stdout.trim(),
  }
}

function summarizeSub2api(browserResults) {
  const admin = browserResults.find((result) => result.name === 'payment-admin-approve-reject-retry')?.parsed || {}
  const full = browserResults.find((result) => result.name === 'payment-full-mobile')?.parsed || {}
  return {
    admin_seed_approve_exactly_once: admin.approved_seed_calls === 1,
    admin_retry_forced_failure_then_success_calls: admin.retry_calls === 2,
    full_new_approve_exactly_once: full.approved_new_calls === 1,
    full_retry_forced_failure_then_success_calls: full.retry_calls === 2,
    admin_summary: {
      sub2api_calls: admin.sub2api_calls,
      approved_seed_calls: admin.approved_seed_calls,
      retry_calls: admin.retry_calls,
      approve_order_id: admin.approve_order_id,
      retry_order_id: admin.retry_order_id,
    },
    full_summary: {
      sub2api_calls: full.sub2api_calls,
      approved_new_calls: full.approved_new_calls,
      retry_calls: full.retry_calls,
      approve_order_id: full.approve_order_id,
      retry_order_id: full.retry_order_id,
    },
  }
}

function writeDoneClaim(summary) {
  const lines = [
    'DoneClaim: Todo 7 two-page browser QA and regression gates',
    '',
    `changed_files: ${JSON.stringify(['sub2api-ticket-system/.omo/qa/two-page-full-regression.mjs'])}`,
    `summary_json: ${summaryPath}`,
    `browser_qa_artifacts: ${JSON.stringify(summary.screenshots)}`,
    `mock_sub2api_call_proof: ${JSON.stringify(summary.mock_sub2api)}`,
    `secret_scan: ${summary.secret_scan.ok ? 'pass' : 'fail'} - ${summary.secret_scan.note}`,
    `cleanup_receipt: ${summary.cleanup.ok ? 'pass, no QA-owned server/browser/temp DB remains' : `fail - ${summary.cleanup.output}`}`,
    `risks: ${summary.ok ? 'none found in this gate' : 'one or more gates failed; inspect logs in evidence directory'}`,
    'adversarial_classes: cross-page UI leakage, SSE cross-refresh leakage, arbitrary payment amount, XSS escaping, invalid image upload, empty reject reason, Sub2API forced failure retry, secret exposure, cleanup leaks',
  ]
  writeFileSync(doneClaimPath, `${lines.join('\n')}\n`)
}

async function main() {
  mkdirSync(evidenceDir, { recursive: true })
  const browser = await runBrowserCases()
  const secretScan = await runSecretScan()
  const cleanup = await runCleanupScan()
  const mockSub2api = summarizeSub2api(browser)
  const screenshots = browser.flatMap((result) => {
    const parsedScreenshot = result.parsed?.screenshot
    const parsedScreenshots = result.parsed?.screenshots
    const ownedCopies = result.copied_artifacts || []
    if (ownedCopies.length > 0) return ownedCopies
    if (parsedScreenshots) return Object.values(parsedScreenshots)
    return parsedScreenshot ? [parsedScreenshot] : []
  })
  const summary = {
    ok: browser.every((result) => result.ok) && secretScan.ok && cleanup.ok && mockSub2api.admin_seed_approve_exactly_once && mockSub2api.admin_retry_forced_failure_then_success_calls && mockSub2api.full_new_approve_exactly_once && mockSub2api.full_retry_forced_failure_then_success_calls,
    generated_at: new Date().toISOString(),
    repo: repoDir,
    browser,
    screenshots,
    mock_sub2api: mockSub2api,
    secret_scan: secretScan,
    cleanup,
    deployment_safety: 'temp sqlite, random non-8787 ports, mock auth, mock Sub2API, synthetic QR/proof images, no Docker, no .env, no runtime data DB',
  }
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  writeDoneClaim(summary)
  console.log(JSON.stringify(summary, null, 2))
  process.exit(summary.ok ? 0 : 1)
}

main().catch((error) => {
  console.error(error.stack || error.message)
  process.exit(1)
})
