# PROJECT KNOWLEDGE BASE

**Generated:** 2026-06-10
**Commit:** unavailable (not a git repo)
**Branch:** unavailable (not a git repo)

## OVERVIEW

Standalone ticket system for sub2api iframe menus. Plain Node.js ESM app: no framework, no bundler, no TypeScript, no committed CI.

## STRUCTURE

```text
sub2api-ticket-system/
├── server.js              # process bootstrap: env, store, HTTP listen
├── src/                   # backend routing + SQLite domain store
├── public/                # static browser UI served directly
├── test/                  # node:test API coverage
├── data/                  # runtime SQLite + optional legacy JSON import
└── README.md              # Chinese operator docs and validation commands
```

## WHERE TO LOOK

| Task | Location | Notes |
|------|----------|-------|
| Startup/env changes | `server.js` | `HOST`, `PORT`, `SUB2API_BASE_URL`; creates `TicketStore` and server |
| API routes/auth | `src/ticketServer.js` | Manual `node:http` routing; sub2api token auth via `/api/v1/auth/me` |
| Ticket persistence | `src/ticketStore.js` | `node:sqlite`, schema creation, legacy JSON import, domain validation |
| Browser behavior | `public/app.js` | Handwritten static SPA logic; no build step or framework |
| Browser markup/styles | `public/index.html`, `public/styles.css` | Served directly from `public/` |
| Tests | `test/server.test.js` | Native Node test runner with inline mocks/temp SQLite files |
| Operator instructions | `README.md` | Chinese docs; keep commands and env examples in sync |

## CODE MAP

| Symbol | Type | Location | Role |
|--------|------|----------|------|
| `createTicketServer` | function | `src/ticketServer.js` | Wraps `createHandler` with `node:http.createServer` |
| `createHandler` | function | `src/ticketServer.js` | Request dispatch between `/api/*` and static assets |
| `authenticateRequest` | function | `src/ticketServer.js` | Extracts token and validates against sub2api |
| `TicketStore` | class | `src/ticketStore.js` | SQLite-backed ticket/message/event repository |
| `validateTicketInput` | function | `src/ticketStore.js` | Normalizes category/priority and validates title/content |
| `buildHarness` | test helper | `test/server.test.js` | In-process API test harness; avoids binding a real port |

## CONVENTIONS

- Node `>=24`; `node:sqlite` is used directly and may emit experimental warnings.
- ESM only: `package.json` has `"type": "module"`; imports include explicit `.js` extensions.
- Existing JS style: 2-space indentation, single quotes, semicolon-free, trailing commas in multiline literals/calls.
- API/database payloads use snake_case fields: `user_id`, `created_at`, `event_type`, `message_count`.
- JS functions/classes use camelCase/PascalCase: `createTicketServer`, `TicketStore`, `adminSummary`.
- User-facing strings are mostly Chinese; keep README/operator-facing text in Chinese unless scope says otherwise.
- Tests use `node:test` + `node:assert/strict`; add `test/*.test.js` files, not Jest/Vitest configs.

## ANTI-PATTERNS (THIS PROJECT)

- Do not introduce Express/Fastify/Next/Vite/build tooling for small route or UI changes.
- Do not commit runtime data or logs: `data/tickets.sqlite*`, `data/tickets.json`, `*.log` are generated/runtime artifacts.
- Do not assume auth works without `SUB2API_BASE_URL`; API requests fail until it points at sub2api.
- Do not replace the temp-file test harness with network-bound tests unless the behavior truly requires a listening server.
- Do not add lint/formatter/coverage tooling as part of unrelated changes; none is currently configured.

## UNIQUE STYLES

- Backend is handcrafted `node:http`; routes are `if` blocks inside `handleApi`, not a router table.
- Static frontend is served by `serveStatic`; `/` maps to `public/index.html`, unknown static paths fall back to the same file.
- iframe embedding is intentional: responses set `X-Frame-Options: ALLOWALL` and `Content-Security-Policy: frame-ancestors *`.
- `TicketStore` auto-creates schema on construction and imports `data/tickets.json` only if SQLite is empty.
- Valid ticket domains are fixed in `src/ticketStore.js`: statuses `open|answered|closed`, priorities `low|normal|high`, categories `account|billing|api|bug|general`.

## COMMANDS

```bash
npm start
npm run dev
npm test
node --check server.js
node --check src/ticketServer.js
node --check src/ticketStore.js
node --check public/app.js
```

## NOTES

- `npm start` and `npm run dev` are identical (`node server.js`); there is no watch mode.
- Default bind is `HOST=127.0.0.1`, `PORT=8787`.
- Required practical startup: `SUB2API_BASE_URL=https://你的-sub2api-域名 node server.js`.
- Tests mock sub2api auth fetches internally and create isolated SQLite files under the OS temp directory.
- This directory is not currently a git repository, so no branch/commit metadata is available.
