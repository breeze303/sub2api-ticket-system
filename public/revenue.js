import {
  applyInitialTheme,
  escapeHTML,
  formatDate,
  formatMoney,
  loadSession,
  pageUrl,
  renderThemeToggle,
  request,
  showToast,
  toggleTheme,
} from './shared.js'

const presets = [
  ['today', '今天'],
  ['7d', '近 7 天'],
  ['30d', '近 30 天'],
  ['all', '全部'],
]

const statusLabels = {
  submitted: 'submitted / 待审核',
  rejected: 'rejected / 已拒绝',
  credit_failed: 'credit_failed / 发放失败',
  credited: 'credited / 已到账',
  approved: 'approved / 已审核',
  crediting: 'crediting / 发放中',
  awaiting_proof: 'awaiting_proof / 待提交凭证',
  cancelled: 'cancelled / 已取消',
  expired: 'expired / 已过期',
}

const state = {
  session: null,
  stats: null,
  filters: readFilters(),
}

const els = {
  refreshBtn: document.querySelector('#refreshBtn'),
  paymentDeskLink: document.querySelector('#paymentDeskLink'),
  themeToggle: document.querySelector('#themeToggle'),
  sessionPill: document.querySelector('#sessionPill'),
  mainShell: document.querySelector('#mainShell'),
  revenueContent: document.querySelector('#revenueContent'),
  revenueFilters: document.querySelector('#revenueFilters'),
  revenueAccessDenied: document.querySelector('#revenueAccessDenied'),
  revenueCurrencyTabs: document.querySelector('#revenueCurrencyTabs'),
  revenuePipeline: document.querySelector('#revenuePipeline'),
  revenueTrend: document.querySelector('#revenueTrend'),
  revenueTopPlans: document.querySelector('#revenueTopPlans'),
  revenueTopUsers: document.querySelector('#revenueTopUsers'),
  toast: document.querySelector('#toast'),
}

const paymentForwardedParams = new Set([
  'token',
  'theme',
  'lang',
  'ui_mode',
  'src_host',
  'src_url',
])

function isAdmin() {
  return state.session?.is_admin === true || state.session?.role === 'admin' || state.session?.user?.role === 'admin'
}

function toast(message) {
  showToast(els.toast, message)
}

function paymentDeskUrl(search = window.location.search) {
  const forwardedSearch = new URLSearchParams()
  for (const [key, value] of new URLSearchParams(search).entries()) {
    if (paymentForwardedParams.has(key)) forwardedSearch.set(key, value)
  }
  return pageUrl('/payments', { search: forwardedSearch })
}

function readFilters(params = new URLSearchParams(window.location.search)) {
  return {
    preset: params.get('preset') || '30d',
    from: params.get('from') || '',
    to: params.get('to') || '',
    currency: (params.get('currency') || '').toUpperCase(),
  }
}

function writeFilters() {
  const url = new URL(window.location.href)
  for (const key of ['preset', 'from', 'to', 'currency']) url.searchParams.delete(key)
  for (const [key, value] of Object.entries(state.filters)) {
    if (value) url.searchParams.set(key, value)
  }
  window.history.replaceState({}, '', url.toString())
}

function money(amount, currency) {
  return formatMoney(amount, currency || state.filters.currency || 'CNY')
}

function paymentAmount(item) {
  return item.payment_amount ?? item.credited_amount
}

function paymentCount(item) {
  return item.payment_count ?? item.credited_count
}

function averagePaymentAmount(item) {
  return item.average_payment_amount ?? item.average_credited_amount
}

function badge(status) {
  const danger = status === 'rejected' || status === 'credit_failed'
  const type = danger ? 'danger' : status === 'credited' ? 'credited' : 'answered'
  return `<span class="badge ${type}">${escapeHTML(statusLabels[status] || status || '-')}</span>`
}

function renderSession() {
  if (!state.session) {
    els.sessionPill.textContent = '正在载入'
    return
  }
  const role = isAdmin() ? '管理员' : '用户'
  els.sessionPill.textContent = `${role} · ${state.session.user_name || state.session.user_id || state.session.user?.username || '-'}`
  els.mainShell?.classList.toggle('admin-mode', isAdmin())
}

function replacePanel(panel, title, hint, body) {
  panel.innerHTML = `
    <div class="panel-header responsive">
      <div><h2>${escapeHTML(title)}</h2><p>${escapeHTML(hint)}</p></div>
    </div>
    ${body}
  `
}

function renderFilters() {
  els.revenueAccessDenied.classList.toggle('hidden', isAdmin())
  if (!isAdmin()) return
  const { preset, from, to, currency } = state.filters
  const quickFilters = presets.map(([value, label]) => `
    <button class="ghost-btn compact ${preset === value ? 'active' : ''}" type="button" data-preset="${value}" aria-pressed="${preset === value}">${label}</button>
  `).join('')
  els.revenueFilters.querySelector('.filter-bar').innerHTML = `
    <label><span>快捷范围</span><div class="header-actions">${quickFilters}</div></label>
    <label><span>开始日期</span><input id="revenueFromInput" type="date" value="${escapeHTML(from)}"></label>
    <label><span>结束日期</span><input id="revenueToInput" type="date" value="${escapeHTML(to)}"></label>
    <label><span>币种筛选</span><input id="revenueCurrencyInput" maxlength="10" value="${escapeHTML(currency)}" placeholder="全部币种"></label>
  `
  bindFilterEvents()
}

function renderCurrencies() {
  const currencies = Array.isArray(state.stats?.currencies) ? state.stats.currencies : []
  const cards = currencies.length ? currencies.map((item) => `
    <article class="summary-card">
      <span>${escapeHTML(item.currency)} 付款收入</span>
      <strong>${escapeHTML(money(paymentAmount(item), item.currency))}</strong>
      <span>${Number(paymentCount(item) || 0)} 笔用户付款 · 均值 ${escapeHTML(money(averagePaymentAmount(item), item.currency))}</span>
    </article>
  `).join('') : '<div class="empty-state compact-empty"><div><h3>暂无付款收入</h3><p>当前筛选范围没有已到账的用户付款订单。</p></div></div>'
  replacePanel(els.revenueCurrencyTabs, '货币维度', '按币种展示用户付款收入，不合并不同货币。', `<div class="summary-grid">${cards}</div>`)
}

function renderPipeline() {
  const rows = Array.isArray(state.stats?.pipeline_snapshot) ? state.stats.pipeline_snapshot : []
  const body = rows.length ? `<div class="admin-recharge-list">${rows.map((item) => `
    <div class="admin-recharge-row">
      <span><strong>${badge(item.status)}</strong><small>${Number(item.count || 0)} 笔 · ${(item.amounts || []).map((sum) => money(sum.payment_amount ?? sum.amount, sum.currency)).join(' / ') || '0'}</small></span>
    </div>
  `).join('')}</div>` : empty('暂无管道数据', '提交、拒绝和发放失败等状态会显示在这里。')
  replacePanel(els.revenuePipeline, '收入管道', '仅在管道中展示 submitted / rejected / credit_failed 等流转状态。', body)
}

function renderTrend() {
  const rows = Array.isArray(state.stats?.daily_series) ? state.stats.daily_series : []
  const max = Math.max(1, ...rows.map((item) => Number(paymentAmount(item)) || 0))
  const body = rows.length ? `<div class="admin-recharge-list">${rows.map((item) => {
    const percent = Math.round(((Number(paymentAmount(item)) || 0) / max) * 100)
    return `
    <div class="admin-recharge-row" style="--trend-percent: ${percent}">
      <span><strong>${escapeHTML(item.date)} · ${escapeHTML(item.currency)}</strong><small>${escapeHTML(money(paymentAmount(item), item.currency))} · ${Number(paymentCount(item) || 0)} 笔用户付款</small></span>
      <span class="badge credited">${percent}%</span>
    </div>
  `}).join('')}</div>` : empty('暂无趋势数据', '周期内没有已到账的用户付款订单。')
  replacePanel(els.revenueTrend, '收入趋势', '按天展示用户付款收入，条目比例基于当前筛选峰值。', body)
}

function renderRanked(panel, title, hint, items, labelKey) {
  const body = items.length ? `<div class="admin-recharge-list">${items.map((item, index) => `
    <div class="admin-recharge-row">
      <span><strong>${index + 1}. ${escapeHTML(item[labelKey] || '-')}</strong><small>${escapeHTML(item.currency)} · ${Number(paymentCount(item) || 0)} 笔用户付款</small></span>
      <span class="badge credited">${escapeHTML(money(paymentAmount(item), item.currency))}</span>
    </div>
  `).join('')}</div>` : empty('暂无排行数据', '当前筛选范围没有可排行的用户付款订单。')
  replacePanel(panel, title, hint, body)
}

function empty(title, hint) {
  return `<div class="empty-state compact-empty"><div><h3>${escapeHTML(title)}</h3><p>${escapeHTML(hint)}</p></div></div>`
}

function renderStats() {
  renderCurrencies()
  renderPipeline()
  renderTrend()
  renderRanked(els.revenueTopPlans, 'Top 套餐', '按套餐和币种统计用户付款收入。', Array.isArray(state.stats?.top_plans) ? state.stats.top_plans : [], 'plan_title')
  renderRanked(els.revenueTopUsers, 'Top 用户', '仅展示后端返回的脱敏用户标识。', Array.isArray(state.stats?.top_users) ? state.stats.top_users : [], 'masked_user_id')
}

function bindFilterEvents() {
  for (const button of els.revenueFilters.querySelectorAll('[data-preset]')) {
    button.addEventListener('click', () => {
      state.filters.preset = button.dataset.preset
      state.filters.from = ''
      state.filters.to = ''
      refreshStats().catch((error) => toast(error.message))
    })
  }
  for (const input of els.revenueFilters.querySelectorAll('input')) {
    input.addEventListener('change', () => {
      state.filters.from = document.querySelector('#revenueFromInput')?.value || ''
      state.filters.to = document.querySelector('#revenueToInput')?.value || ''
      state.filters.currency = (document.querySelector('#revenueCurrencyInput')?.value || '').trim().toUpperCase()
      refreshStats().catch((error) => toast(error.message))
    })
  }
}

function renderAccessDenied() {
  els.revenueAccessDenied.classList.remove('hidden')
  els.revenueAccessDenied.innerHTML = '<div class="empty-state"><h3>暂无收入权限</h3><p>当前账号没有查看收入统计的访问权限，请使用管理员账号进入。</p></div>'
  for (const panel of [els.revenueCurrencyTabs, els.revenuePipeline, els.revenueTrend, els.revenueTopPlans, els.revenueTopUsers]) {
    panel.classList.add('hidden')
  }
}

async function refreshStats() {
  if (!isAdmin()) return
  writeFilters()
  renderFilters()
  const query = { ...state.filters }
  state.stats = await request('/api/admin/revenue/stats', { query })
  for (const panel of [els.revenueCurrencyTabs, els.revenuePipeline, els.revenueTrend, els.revenueTopPlans, els.revenueTopUsers]) {
    panel.classList.remove('hidden')
  }
  renderStats()
}

async function init() {
  applyInitialTheme()
  renderThemeToggle(els.themeToggle)
  if (els.paymentDeskLink) els.paymentDeskLink.href = paymentDeskUrl()
  els.themeToggle?.addEventListener('click', () => toggleTheme(els.themeToggle))
  els.refreshBtn?.addEventListener('click', () => refreshStats().catch((error) => toast(error.message)))
  try {
    state.session = await loadSession()
    renderSession()
    renderFilters()
    if (!isAdmin()) {
      renderAccessDenied()
      return
    }
    await refreshStats()
  } catch (error) {
    renderAccessDenied()
    toast(error.message || '收入统计载入失败')
  }
}

init()
