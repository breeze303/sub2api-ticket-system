import {
  allowedImageTypes,
  apiUrl,
  applyInitialTheme,
  escapeHTML,
  formatBytes,
  formatDate,
  formatMoney,
  loadSession,
  maxImageSize,
  readFileAsDataUrl,
  renderThemeToggle,
  request,
  pageUrl,
  showToast,
  toggleTheme,
} from './shared.js'

const state = {
  session: null,
  plans: [],
  orders: [],
  selectedOrder: null,
  selectedPlan: null,
  selectedPlanId: '',
  proofImage: null,
  proofSubmitting: false,
  adminPlans: [],
  adminOrders: [],
  selectedAdminPlan: null,
  selectedAdminOrder: null,
  adminView: 'orders',
  adminOrdersControlsOpen: false,
  adminQrImage: null,
  adminFilters: {
    status: 'all',
    q: '',
  },
  eventsSource: null,
  refreshInterval: null,
  refreshing: false,
  liveUpdatesCleanupBound: false,
}

const refreshIntervalMs = 8000

const els = {
  themeToggle: document.querySelector('#themeToggle'),
  sessionPill: document.querySelector('#sessionPill'),
  mainShell: document.querySelector('#mainShell'),
  rechargePanel: document.querySelector('#rechargePanel'),
  rechargeContent: document.querySelector('#rechargeContent'),
  adminToolsPanel: document.querySelector('#adminToolsPanel'),
  adminRechargeTools: document.querySelector('#adminRechargeTools'),
  revenueStatsLink: document.querySelector('#revenueStatsLink'),
  toast: document.querySelector('#toast'),
}

const revenueForwardedParams = new Set([
  'token',
  'theme',
  'lang',
  'ui_mode',
  'src_host',
  'src_url',
])

const statusLabels = {
  awaiting_proof: '待提交凭证',
  submitted: '待审核',
  approved: '已审核',
  crediting: '发放中',
  credited: '已到账',
  rejected: '已拒绝',
  credit_failed: '发放失败',
  cancelled: '已取消',
  expired: '已过期',
}

const eventLabels = {
  order_created: '创建充值订单',
  proof_submitted: '提交付款凭证',
  approved: '审核通过',
  crediting: '开始发放余额',
  credit_success: '余额发放成功',
  credit_failure: '余额发放失败',
  rejected: '拒绝充值',
  cancelled: '取消订单',
  expired: '订单过期',
}

function toast(message) {
  showToast(els.toast, message)
}

function money(amount, currency) {
  return formatMoney(amount, currency || 'CNY')
}

function paymentReference(order) {
  const reference = order.payment_reference || '-'
  const stalePendingReferenceLabels = new Set([
    ['流', '水', ' ', '待', '填', '写'].join(''),
    ['流', '水', '号', ' ', '待', '填', '写'].join(''),
  ])
  return stalePendingReferenceLabels.has(reference) ? '-' : reference
}

function planPaymentAmount(plan) {
  return plan?.payment_amount ?? plan?.amount ?? 0
}

function planPaymentCurrency(plan) {
  return plan?.payment_currency || plan?.currency || 'CNY'
}

function planCreditAmount(plan) {
  return plan?.credit_amount ?? plan?.amount ?? 0
}

function planCreditCurrency(plan) {
  return plan?.credit_currency || plan?.currency || 'CNY'
}

function splitAmountPair(item) {
  return {
    payment: money(planPaymentAmount(item), planPaymentCurrency(item)),
    credit: money(planCreditAmount(item), planCreditCurrency(item)),
  }
}

function splitAmountSummary(item) {
  const amounts = splitAmountPair(item)
  return `支付 ${amounts.payment} · 到账 ${amounts.credit}`
}

function planQrUrl(planId) {
  return apiUrl(`/api/recharge/plans/${planId}/qr`)
}

function revenueUrl(search = window.location.search) {
  const forwardedSearch = new URLSearchParams()
  for (const [key, value] of new URLSearchParams(search).entries()) {
    if (revenueForwardedParams.has(key)) forwardedSearch.set(key, value)
  }
  return pageUrl('/revenue', { search: forwardedSearch })
}

function badgeClass(status) {
  if (status === 'credited') return 'credited'
  if (status === 'rejected' || status === 'credit_failed' || status === 'expired') return 'danger'
  if (status === 'submitted') return 'warning'
  if (status === 'approved' || status === 'crediting') return 'answered'
  return 'open'
}

function statusBadge(status) {
  return `<span class="badge ${badgeClass(status)}">${escapeHTML(statusLabels[status] || status || '-')}</span>`
}

function imagePayload(file, data) {
  return {
    name: file.name,
    type: file.type,
    data,
  }
}

function validateImageFile(file, label) {
  if (!file) return `请上传${label}`
  if (!allowedImageTypes.has(file.type)) return `${label}类型不支持`
  if (file.size > maxImageSize) return `${label}不能超过 ${formatBytes(maxImageSize)}`
  return ''
}

async function readImagePayload(file, label) {
  const error = validateImageFile(file, label)
  if (error) throw new Error(error)
  const data = await readFileAsDataUrl(file)
  return imagePayload(file, data)
}

function renderSession() {
  if (!state.session) {
    els.sessionPill.textContent = '未登录'
    return
  }
  const role = state.session.is_admin ? '管理员' : '用户'
  els.sessionPill.textContent = `${role} · ${state.session.user_name || state.session.user_email || state.session.user_id}`
}

function renderUserPayment() {
  const selectedOrder = state.selectedOrder
  const selectedPlan = state.selectedPlan
  els.rechargeContent.innerHTML = `
    <div class="recharge-stack">
      <section class="recharge-selected">
        <div class="recharge-summary">
          <div>
            <h3>固定面额充值</h3>
            <p>只能选择管理员配置的固定二维码方案，不支持自定义金额。</p>
          </div>
        </div>
        ${renderPlanList()}
      </section>
      ${selectedOrder ? renderSelectedOrder(selectedOrder) : selectedPlan ? renderSelectedPlan(selectedPlan) : renderUserEmpty()}
      <section class="recharge-selected">
        <div class="recharge-history-head">
          <h3>充值历史</h3>
          <span class="muted-copy">${state.orders.length} 条记录</span>
        </div>
        ${renderOrderHistory()}
      </section>
    </div>
  `
}

 function renderPlanList() {
   if (!state.plans.length) {
     return '<div class="empty-state compact-empty"><div><span class="empty-icon">¥</span><h3>暂无可用面额</h3><p>请联系管理员启用充值二维码方案。</p></div></div>'
   }
   return `
     <div class="recharge-plan-list">
       ${state.plans.map((plan) => `
         <button class="recharge-plan ${String(plan.id) === String(state.selectedPlanId) ? 'active' : ''}" type="button" data-plan-id="${escapeHTML(plan.id)}">
           <span class="recharge-plan-head">
            <span class="recharge-plan-label">充值面额</span>
            <strong class="recharge-plan-amount">${escapeHTML(money(planPaymentAmount(plan), planPaymentCurrency(plan)))}</strong>
            <span class="recharge-plan-action">点击选择</span>
           </span>
             <p>${escapeHTML(plan.instructions || '付款后请提交付款截图。')}</p>
         </button>
       `).join('')}
     </div>
  `
}

function renderUserEmpty() {
  return `
    <section class="empty-state recharge-empty">
      <div>
        <span class="empty-icon">QR</span>
        <h3>请选择固定面额</h3>
        <p>选择方案后会显示收款二维码，提交凭证时再创建订单。</p>
      </div>
    </section>
  `
}

 function renderSelectedPlan(plan) {
   return `
     <section class="recharge-selected">
      <div class="recharge-amount-cards">
        <div class="recharge-amount-card payment">
          <span>用户付款</span>
          <strong>${escapeHTML(money(planPaymentAmount(plan), planPaymentCurrency(plan)))}</strong>
        </div>
        <div class="recharge-amount-card credit">
          <span>实际到账</span>
          <strong>${escapeHTML(money(planCreditAmount(plan), planCreditCurrency(plan)))}</strong>
        </div>
      </div>
       <div class="recharge-qr-wrap recharge-qr-highlight">
         <img class="recharge-qr" alt="充值收款二维码" src="${escapeHTML(planQrUrl(plan.id))}">
       </div>
       ${renderProofForm()}
    </section>
  `
}

function renderSelectedOrder(order) {
  return `
    <section class="recharge-selected">
      <div class="recharge-order-head">
        <div>
          <h4>当前订单</h4>
          <strong>${escapeHTML(order.id)}</strong>
        </div>
        ${statusBadge(order.status)}
      </div>
      <dl class="recharge-order-meta">
        <dt>方案</dt><dd>${escapeHTML(order.plan_title)}</dd>
        <dt>用户付款</dt><dd>${escapeHTML(money(planPaymentAmount(order), planPaymentCurrency(order)))}</dd>
        <dt>实际到账</dt><dd>${escapeHTML(money(planCreditAmount(order), planCreditCurrency(order)))}</dd>
        <dt>创建</dt><dd>${escapeHTML(formatDate(order.created_at))}</dd>
        <dt>流水</dt><dd>${escapeHTML(paymentReference(order))}</dd>
      </dl>
      <div class="recharge-qr-wrap recharge-qr-highlight">
        <img class="recharge-qr" alt="充值收款二维码" src="${escapeHTML(planQrUrl(order.plan_id))}">
      </div>
      ${order.status === 'awaiting_proof' ? renderProofForm() : renderSubmittedProof(order)}
    </section>
  `
}

function renderProofForm() {
  const submitText = state.proofSubmitting ? '提交中...' : '提交付款凭证'
  const submitDisabled = state.proofSubmitting ? 'disabled aria-busy="true"' : ''
  return `
    <form class="recharge-form" id="rechargeProofForm" novalidate>
      <label class="recharge-file">
        付款截图（仅 1 张）
        <input id="rechargeProofInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" ${state.proofSubmitting ? 'disabled' : ''} required>
        <small>支持 PNG/JPEG/WebP/GIF，最多 ${escapeHTML(formatBytes(maxImageSize))}。</small>
      </label>
      <div id="rechargeProofPreview" class="recharge-proof-preview hidden"></div>
      <div class="recharge-preview-row">
        <p class="muted-copy">系统会自动生成交易流水，只需上传付款截图并确认金额一致。</p>
        <button class="primary-btn" id="submitRechargeBtn" type="submit" ${submitDisabled}>${submitText}</button>
      </div>
    </form>
  `
}

function renderSubmittedProof(order) {
  const image = order.proof_image
  return `
    <div class="recharge-order-detail">
      <div class="recharge-history-row">
        <strong>凭证状态</strong>
        <span>${statusBadge(order.status)}</span>
      </div>
      <p class="muted-copy">付款流水号：${escapeHTML(paymentReference(order))}</p>
      ${order.reject_reason ? `<p class="inline-error">拒绝原因：${escapeHTML(order.reject_reason)}</p>` : ''}
      ${image ? `<div class="proof-image-box admin-proof-box"><img src="${escapeHTML(apiUrl(image.url))}" alt="付款凭证截图"></div>` : '<p class="muted-copy">暂无付款截图。</p>'}
    </div>
  `
}

function renderOrderHistory() {
  if (!state.orders.length) {
    return '<div class="empty-state recharge-history-empty"><div><span class="empty-icon">¥</span><h3>暂无充值记录</h3><p>创建订单后会显示在这里。</p></div></div>'
  }
  return `
    <div class="recharge-history-list">
      ${state.orders.map((order) => `
        <div class="recharge-history-item ${state.selectedOrder?.id === order.id ? 'active' : ''}">
          <button class="recharge-history-select" type="button" data-order-id="${escapeHTML(order.id)}">
            <span class="recharge-history-head">
              <strong>${escapeHTML(order.plan_title)}</strong>
              ${statusBadge(order.status)}
            </span>
            <span class="recharge-history-row">
              <small>${escapeHTML(order.id)}</small>
              <strong>${escapeHTML(splitAmountSummary(order))}</strong>
            </span>
              <p>${escapeHTML(formatDate(order.updated_at))} · ${escapeHTML(paymentReference(order))}</p>
          </button>
        </div>
      `).join('')}
    </div>
  `
}

function renderAdminPayment() {
  if (!state.session?.is_admin) return
  els.adminToolsPanel.classList.remove('hidden')
  els.adminRechargeTools.classList.remove('hidden')
  const isPlanView = state.adminView === 'plans'
  els.adminRechargeTools.innerHTML = `
    <div class="admin-recharge-shell">
      <div class="admin-recharge-toolbar">
        <div class="admin-recharge-primary-actions">
          <div class="admin-recharge-tabs" role="tablist" aria-label="充值管理视图">
            <button class="ghost-btn compact admin-recharge-tab ${!isPlanView ? 'active' : ''}" type="button" role="tab" aria-selected="${!isPlanView}" data-admin-view="orders">订单管理</button>
          </div>
          <a class="ghost-btn compact" href="${escapeHTML(revenueUrl())}" id="revenueStatsLink">查看收入统计</a>
        </div>
        <div class="admin-recharge-tabs" role="tablist" aria-label="二维码方案视图">
          <button class="ghost-btn compact admin-recharge-tab ${isPlanView ? 'active' : ''}" type="button" role="tab" aria-selected="${isPlanView}" data-admin-view="plans">二维码方案</button>
        </div>
      </div>
      ${isPlanView ? renderAdminPlansView() : renderAdminOrdersView()}
    </div>
  `
}

function renderAdminPlansView() {
  return `
    <section class="admin-recharge-column">
      <div class="admin-section-head">
        <div>
          <h3>二维码方案</h3>
          <p>创建、排序、启用或停用固定面额。</p>
        </div>
        <button class="ghost-btn compact" id="resetAdminRechargePlanBtn" type="button">新建方案</button>
      </div>
      ${renderAdminPlanForm()}
      ${renderAdminPlanList()}
    </section>
  `
}

function renderAdminOrdersView() {
  const controlsOpen = state.adminOrdersControlsOpen
  return `
    <section class="admin-recharge-column">
      <div class="admin-order-controls-toggle-row">
        <button class="ghost-btn compact" id="toggleAdminOrderControlsBtn" type="button" aria-expanded="${controlsOpen}" aria-controls="adminOrderControlsPanel">
          ${controlsOpen ? '收起订单筛选' : '展开订单筛选'}
        </button>
      </div>
      <div class="admin-order-controls ${controlsOpen ? '' : 'hidden'}" id="adminOrderControlsPanel" aria-hidden="${!controlsOpen}">
        <div class="admin-section-head">
          <div>
            <h3>订单管理</h3>
            <p>查看付款凭证、处理发放并删除无效订单。</p>
          </div>
        </div>
        ${renderAdminFilters()}
      </div>
      ${renderAdminOrderList()}
      ${state.selectedAdminOrder ? '' : renderAdminOrderEmpty()}
    </section>
  `
}

function renderAdminPlanForm() {
  const plan = state.selectedAdminPlan
  return `
    <form class="admin-recharge-form" id="adminRechargePlanForm">
      <div class="form-grid">
        <label>
          方案名称
          <input id="adminRechargePlanTitle" maxlength="80" value="${escapeHTML(plan?.title || '')}" placeholder="固定 50 元充值" required>
        </label>
        <label>
          排序
          <input id="adminRechargePlanSort" type="number" step="1" value="${escapeHTML(plan?.sort_order ?? '0')}" required>
        </label>
      </div>
      <div class="form-grid split-amount-form-row">
        <label>
          用户付款金额
          <input id="adminRechargePlanPaymentAmount" type="number" min="0.01" step="0.01" value="${escapeHTML(planPaymentAmount(plan) || '')}" placeholder="1" required>
        </label>
        <label>
          付款币种
          <input id="adminRechargePlanPaymentCurrency" maxlength="12" value="${escapeHTML(planPaymentCurrency(plan))}" required>
        </label>
      </div>
      <div class="form-grid split-amount-form-row">
        <label>
          实际到账金额
          <input id="adminRechargePlanCreditAmount" type="number" min="0.01" step="0.01" value="${escapeHTML(planCreditAmount(plan) || '')}" placeholder="10" required>
        </label>
        <label>
          到账币种
          <input id="adminRechargePlanCreditCurrency" maxlength="12" value="${escapeHTML(planCreditCurrency(plan))}" required>
        </label>
      </div>
      <label>
        付款说明
        <textarea id="adminRechargePlanInstructions" maxlength="2000" placeholder="请按固定金额付款，提交付款截图。">${escapeHTML(plan?.instructions || '')}</textarea>
      </label>
      <label class="recharge-file">
        收款二维码${plan ? '（不选择则保留原图）' : ''}
        <input id="adminRechargePlanQrInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" ${plan ? '' : 'required'}>
        <small>${escapeHTML(state.adminQrImage?.name || plan?.qr_image?.original_name || '请选择二维码图片')}</small>
      </label>
      <label class="checkbox-row">
        <input id="adminRechargePlanEnabled" type="checkbox" ${plan?.enabled === false ? '' : 'checked'}>
        立即启用
      </label>
      <div class="admin-action-row">
        <button class="primary-btn" id="saveAdminRechargePlanBtn" type="submit">${plan ? '保存方案' : '创建方案'}</button>
        <button class="status-btn" id="toggleAdminRechargePlanBtn" type="button" ${plan ? '' : 'disabled'}>${plan?.enabled === false ? '启用方案' : '停用方案'}</button>
      </div>
    </form>
  `
}

function renderAdminPlanList() {
  if (!state.adminPlans.length) {
    return '<div class="empty-state compact-empty"><div><span class="empty-icon">QR</span><h3>暂无二维码方案</h3><p>请先创建固定面额方案。</p></div></div>'
  }
  return `
    <div class="admin-recharge-list">
      ${state.adminPlans.map((plan) => `
        <button class="admin-recharge-row ${state.selectedAdminPlan?.id === plan.id ? 'active' : ''}" type="button" data-admin-plan-id="${escapeHTML(plan.id)}">
          <span>
            <strong>${escapeHTML(plan.title)}</strong>
            <small>${escapeHTML(splitAmountSummary(plan))} · 排序 ${escapeHTML(plan.sort_order)} · ${plan.enabled ? '已启用' : '已停用'}</small>
          </span>
          <span class="badge ${plan.enabled ? 'credited' : 'closed'}">${plan.enabled ? '启用' : '停用'}</span>
        </button>
      `).join('')}
    </div>
  `
}

function renderAdminFilters() {
  return `
    <div class="admin-recharge-filters">
      <label>
        状态
        <select id="adminRechargeStatusFilter">
          ${['all', 'awaiting_proof', 'submitted', 'credited', 'rejected', 'credit_failed'].map((status) => `
            <option value="${status}" ${state.adminFilters.status === status ? 'selected' : ''}>${escapeHTML(status === 'all' ? '全部状态' : statusLabels[status])}</option>
          `).join('')}
        </select>
      </label>
      <label>
        搜索
        <input id="adminRechargeSearch" value="${escapeHTML(state.adminFilters.q)}" placeholder="订单、用户、流水号">
      </label>
      <div class="filter-actions">
        <button class="primary-btn compact" id="applyAdminRechargeFiltersBtn" type="button">筛选</button>
        <button class="ghost-btn compact" id="clearAdminRechargeFiltersBtn" type="button">清空</button>
      </div>
    </div>
  `
}

function renderAdminOrderList() {
  if (!state.adminOrders.length) {
    return '<div class="empty-state compact-empty"><div><span class="empty-icon">¥</span><h3>暂无充值订单</h3><p>用户提交凭证后会出现在这里。</p></div></div>'
  }
  return `
    <div class="admin-recharge-list">
      ${state.adminOrders.map((order) => `
        <div class="admin-recharge-order-row">
          <button class="admin-recharge-row ${state.selectedAdminOrder?.id === order.id ? 'active' : ''}" type="button" data-admin-order-id="${escapeHTML(order.id)}">
            <span>
              <strong>${escapeHTML(order.plan_title)} · ${escapeHTML(splitAmountSummary(order))}</strong>
              <small>${escapeHTML(order.user_name || order.user_email || order.user_id)} · ${escapeHTML(formatDate(order.updated_at))}</small>
            </span>
            ${statusBadge(order.status)}
          </button>
        </div>
        ${state.selectedAdminOrder?.id === order.id ? renderAdminOrderDetail(state.selectedAdminOrder) : ''}
      `).join('')}
    </div>
  `
}

function renderAdminOrderEmpty() {
  return '<div class="empty-state compact-empty"><div><span class="empty-icon">审</span><h3>请选择订单</h3><p>查看付款截图、流水号和审核时间线。</p></div></div>'
}

function renderAdminOrderDetail(order) {
  const events = Array.isArray(order.events) ? order.events : []
  return `
    <div class="admin-recharge-detail">
      <div class="recharge-order-head">
        <div>
          <h4>订单详情</h4>
          <strong>${escapeHTML(order.id)}</strong>
        </div>
        ${statusBadge(order.status)}
      </div>
      <dl class="recharge-order-meta admin-recharge-meta">
        <dt>用户</dt><dd>${escapeHTML(order.user_name || order.user_email || order.user_id)}</dd>
        <dt>方案</dt><dd>${escapeHTML(order.plan_title)}</dd>
        <dt>用户付款</dt><dd>${escapeHTML(money(planPaymentAmount(order), planPaymentCurrency(order)))}</dd>
        <dt>实际到账</dt><dd>${escapeHTML(money(planCreditAmount(order), planCreditCurrency(order)))}</dd>
          <dt>流水</dt><dd>${escapeHTML(paymentReference(order))}</dd>
        <dt>创建</dt><dd>${escapeHTML(formatDate(order.created_at))}</dd>
        <dt>更新</dt><dd>${escapeHTML(formatDate(order.updated_at))}</dd>
      </dl>
      ${order.proof_image ? `<div class="proof-image-box admin-proof-box"><img src="${escapeHTML(apiUrl(order.proof_image.url))}" alt="付款凭证截图"></div>` : '<p class="muted-copy">暂无付款凭证截图。</p>'}
      ${order.sub2api_error ? `<div class="inline-error">Sub2API 发放错误：${escapeHTML(order.sub2api_error)}</div>` : ''}
      ${order.reject_reason ? `<div class="inline-error">拒绝原因：${escapeHTML(order.reject_reason)}</div>` : ''}
      <label>
        审核备注
        <textarea class="auto-grow-textarea" id="adminRechargeReviewNote" rows="1" placeholder="审核通过或重试发放时记录备注"></textarea>
      </label>
      <label>
        拒绝原因
        <textarea class="auto-grow-textarea" id="adminRechargeRejectReason" rows="1" placeholder="拒绝时必须填写原因"></textarea>
      </label>
      <div class="admin-action-row">
        <button class="primary-btn success" id="approveRechargeOrderBtn" type="button" ${order.status === 'submitted' ? '' : 'disabled'}>审核通过</button>
        <button class="status-btn danger" id="rejectRechargeOrderBtn" type="button" ${['submitted', 'approved', 'credit_failed'].includes(order.status) ? '' : 'disabled'}>拒绝订单</button>
        <button class="status-btn" id="retryRechargeOrderBtn" type="button" ${order.status === 'credit_failed' ? '' : 'disabled'}>重试发放</button>
        <button class="status-btn danger" id="deleteAdminRechargeOrderBtn" type="button">删除订单</button>
      </div>
      <div class="admin-recharge-timeline">
        <h4>审核时间线</h4>
        ${events.length ? events.map((event) => `
          <div class="timeline-item">
            <span>${escapeHTML(formatDate(event.created_at))} · ${escapeHTML(event.actor_name || event.actor_role)}</span>
            <strong>${escapeHTML(eventLabels[event.event_type] || event.event_type)}</strong>
            <p>${escapeHTML(event.note || `${event.from_status || '-'} → ${event.to_status || '-'}`)}</p>
          </div>
        `).join('') : '<p class="muted-copy">暂无时间线。</p>'}
      </div>
    </div>
  `
}

function resizeTextarea(textarea) {
  textarea.style.height = 'auto'
  textarea.style.height = `${textarea.scrollHeight}px`
}

function bindAutoGrowTextareas() {
  document.querySelectorAll('.auto-grow-textarea').forEach((textarea) => {
    resizeTextarea(textarea)
    textarea.addEventListener('input', () => resizeTextarea(textarea))
  })
}

function bindDynamicEvents() {
  document.querySelectorAll('[data-delete-order-id]').forEach((button) => {
    button.addEventListener('click', (event) => deleteUserOrder(event, button.dataset.deleteOrderId))
  })
  document.querySelectorAll('[data-plan-id]').forEach((button) => {
    button.addEventListener('click', () => selectPlan(button.dataset.planId))
  })
  document.querySelectorAll('[data-order-id]').forEach((button) => {
    button.addEventListener('click', () => selectOrder(button.dataset.orderId))
  })
  document.querySelector('#rechargeProofInput')?.addEventListener('change', handleProofSelected)
  document.querySelector('#rechargeProofForm')?.addEventListener('submit', submitProof)

  document.querySelectorAll('[data-admin-view]').forEach((button) => {
    button.addEventListener('click', () => setAdminView(button.dataset.adminView))
  })
  document.querySelector('#resetAdminRechargePlanBtn')?.addEventListener('click', resetAdminPlanForm)
  document.querySelector('#adminRechargePlanQrInput')?.addEventListener('change', handleAdminQrSelected)
  document.querySelector('#adminRechargePlanForm')?.addEventListener('submit', saveAdminPlan)
  document.querySelector('#toggleAdminRechargePlanBtn')?.addEventListener('click', toggleAdminPlan)
  document.querySelectorAll('[data-admin-plan-id]').forEach((button) => {
    button.addEventListener('click', () => selectAdminPlan(button.dataset.adminPlanId))
  })
  document.querySelectorAll('[data-admin-order-id]').forEach((button) => {
    button.addEventListener('click', () => selectAdminOrder(button.dataset.adminOrderId))
  })
  document.querySelectorAll('[data-admin-delete-order-id]').forEach((button) => {
    button.addEventListener('click', (event) => deleteAdminOrder(event, button.dataset.adminDeleteOrderId))
  })
  document.querySelector('#toggleAdminOrderControlsBtn')?.addEventListener('click', toggleAdminOrderControls)
  document.querySelector('#applyAdminRechargeFiltersBtn')?.addEventListener('click', applyAdminFilters)
  document.querySelector('#clearAdminRechargeFiltersBtn')?.addEventListener('click', clearAdminFilters)
  document.querySelector('#approveRechargeOrderBtn')?.addEventListener('click', approveSelectedOrder)
  document.querySelector('#rejectRechargeOrderBtn')?.addEventListener('click', rejectSelectedOrder)
  document.querySelector('#retryRechargeOrderBtn')?.addEventListener('click', retrySelectedOrder)
  document.querySelector('#deleteAdminRechargeOrderBtn')?.addEventListener('click', (event) => deleteAdminOrder(event, state.selectedAdminOrder?.id))
  bindAutoGrowTextareas()
}

function renderAll() {
  renderSession()
  if (els.revenueStatsLink) els.revenueStatsLink.href = revenueUrl()
  const isAdmin = Boolean(state.session?.is_admin)
  els.mainShell.classList.toggle('admin-mode', isAdmin)
  if (isAdmin) {
    els.rechargePanel.classList.add('hidden')
    els.rechargeContent.innerHTML = ''
    renderAdminPayment()
  } else {
    els.rechargePanel.classList.remove('hidden')
    renderUserPayment()
    els.adminToolsPanel.classList.add('hidden')
    els.adminRechargeTools.classList.add('hidden')
    els.adminRechargeTools.innerHTML = ''
  }
  bindDynamicEvents()
}

async function refreshUserData() {
  const [plans, orders] = await Promise.all([
    request('/api/recharge/plans'),
    request('/api/recharge/orders'),
  ])
  state.plans = plans.plans || []
  state.orders = orders.orders || []
  if (state.selectedPlan) {
    state.selectedPlan = state.plans.find((plan) => String(plan.id) === String(state.selectedPlanId)) || null
    if (!state.selectedPlan) state.selectedPlanId = ''
  }
  if (state.selectedOrder) {
    state.selectedOrder = state.orders.find((order) => order.id === state.selectedOrder.id) || state.selectedOrder
  }
  renderAll()
}

async function refreshAdminData() {
  if (!state.session?.is_admin) return
  const query = {
    include_disabled: '1',
  }
  const orderQuery = {
    page_size: '50',
    status: state.adminFilters.status,
    q: state.adminFilters.q,
  }
  const [plans, orders] = await Promise.all([
    request('/api/admin/recharge/plans', { query }),
    request('/api/admin/recharge/orders', { query: orderQuery }),
  ])
  state.adminPlans = plans.plans || []
  state.adminOrders = orders.orders || []
  if (state.selectedAdminPlan) {
    state.selectedAdminPlan = state.adminPlans.find((plan) => plan.id === state.selectedAdminPlan.id) || state.selectedAdminPlan
  }
  if (state.selectedAdminOrder) {
    await loadAdminOrder(state.selectedAdminOrder.id)
  }
  renderAll()
}

async function refreshEverything() {
  await refreshUserData()
  await refreshAdminData()
}

async function refreshCurrentData() {
  if (state.refreshing) return
  state.refreshing = true
  try {
    const refresh = state.session?.is_admin ? refreshAdminData : refreshUserData
    await refresh()
  } finally {
    state.refreshing = false
  }
}

function selectPlan(planId) {
  if (String(state.selectedPlanId) === String(planId) && state.selectedPlan) {
    state.selectedPlanId = ''
    state.selectedPlan = null
    state.selectedOrder = null
    state.proofImage = null
    renderAll()
    return
  }

  const plan = state.plans.find((candidate) => String(candidate.id) === String(planId))
  if (!plan) return
  state.selectedPlanId = planId
  state.selectedPlan = plan
  state.selectedOrder = null
  state.proofImage = null
  renderAll()
}

async function createOrder(planId) {
  const result = await request('/api/recharge/orders', {
    method: 'POST',
    body: JSON.stringify({ plan_id: planId }),
  })
  return result.order
}

async function selectOrder(orderId) {
  if (state.selectedOrder?.id === orderId) {
    state.selectedOrder = null
    state.proofImage = null
    renderAll()
    return
  }

  try {
    const result = await request(`/api/recharge/orders/${orderId}`)
    state.selectedOrder = result.order
    state.selectedPlan = null
    state.selectedPlanId = result.order.plan_id || ''
    state.proofImage = null
    renderAll()
  } catch (error) {
    toast(error.message)
  }
}

async function handleProofSelected(event) {
  const files = Array.from(event.target.files || [])
  if (files.length !== 1) {
    state.proofImage = null
    toast('请上传且仅上传一张付款截图')
    renderAll()
    return
  }
  const file = files[0]
  const error = validateImageFile(file, '付款截图')
  if (error) {
    state.proofImage = null
    toast(error)
    renderAll()
    return
  }
  const data = await readFileAsDataUrl(file)
  state.proofImage = imagePayload(file, data)
  const preview = document.querySelector('#rechargeProofPreview')
  if (preview) {
    preview.classList.remove('hidden')
    preview.innerHTML = `
      <img alt="付款截图预览" src="${escapeHTML(data)}">
      <div>
        <strong>${escapeHTML(file.name)}</strong>
        <small>${escapeHTML(formatBytes(file.size))}</small>
      </div>
    `
  }
}

async function submitProof(event) {
  event.preventDefault()
  if (state.proofSubmitting) return
  if (!state.selectedOrder && !state.selectedPlan) return
  if (!state.proofImage) {
    toast('请上传付款截图')
    return
  }
  state.proofSubmitting = true
  renderAll()
  try {
    let order = state.selectedOrder
    if (!order) {
      order = await createOrder(state.selectedPlanId)
      state.selectedOrder = order
      state.selectedPlan = null
      state.selectedPlanId = order.plan_id || state.selectedPlanId
    }
    const result = await request(`/api/recharge/orders/${order.id}/proof`, {
      method: 'POST',
      body: JSON.stringify({
        proof_image: state.proofImage,
      }),
    })
    state.selectedOrder = result.order
    state.selectedPlan = null
    state.selectedPlanId = result.order.plan_id || state.selectedPlanId
    state.proofImage = null
    state.proofSubmitting = false
    toast('付款凭证已提交，等待管理员审核')
    await refreshUserData()
  } catch (error) {
    state.proofSubmitting = false
    renderAll()
    toast(error.message)
  }
}

function resetAdminPlanForm() {
  state.selectedAdminPlan = null
  state.adminQrImage = null
  renderAll()
}

function setAdminView(view) {
  if (view !== 'plans' && view !== 'orders') return
  state.adminView = view
  renderAll()
}

function toggleAdminOrderControls() {
  state.adminOrdersControlsOpen = !state.adminOrdersControlsOpen
  renderAll()
}

function selectAdminPlan(planId) {
  state.selectedAdminPlan = state.adminPlans.find((plan) => plan.id === planId) || null
  state.adminQrImage = null
  renderAll()
}

async function handleAdminQrSelected(event) {
  const file = event.target.files?.[0]
  try {
    state.adminQrImage = await readImagePayload(file, '二维码图片')
    const hint = document.querySelector('#adminRechargePlanQrInput')?.closest('label')?.querySelector('small')
    if (hint) hint.textContent = state.adminQrImage.name
  } catch (error) {
    state.adminQrImage = null
    toast(error.message)
  }
}

function adminPlanPayload() {
  const payload = {
    title: document.querySelector('#adminRechargePlanTitle')?.value.trim() || '',
    payment_amount: Number(document.querySelector('#adminRechargePlanPaymentAmount')?.value || 0),
    payment_currency: document.querySelector('#adminRechargePlanPaymentCurrency')?.value.trim() || 'CNY',
    credit_amount: Number(document.querySelector('#adminRechargePlanCreditAmount')?.value || 0),
    credit_currency: document.querySelector('#adminRechargePlanCreditCurrency')?.value.trim() || 'CNY',
    instructions: document.querySelector('#adminRechargePlanInstructions')?.value.trim() || '',
    enabled: Boolean(document.querySelector('#adminRechargePlanEnabled')?.checked),
    sort_order: document.querySelector('#adminRechargePlanSort')?.value.trim() || '0',
  }
  if (state.adminQrImage) payload.qr_image = state.adminQrImage
  return payload
}

async function saveAdminPlan(event) {
  event.preventDefault()
  const payload = adminPlanPayload()
  if (!state.selectedAdminPlan && !payload.qr_image) {
    toast('请上传二维码图片')
    return
  }
  try {
    const wasEditing = Boolean(state.selectedAdminPlan)
    const result = await request(state.selectedAdminPlan ? `/api/admin/recharge/plans/${state.selectedAdminPlan.id}` : '/api/admin/recharge/plans', {
      method: state.selectedAdminPlan ? 'PATCH' : 'POST',
      body: JSON.stringify(payload),
    })
    state.selectedAdminPlan = result.plan
    state.adminQrImage = null
    toast(wasEditing ? '充值方案已保存' : '充值方案已创建')
    await refreshEverything()
  } catch (error) {
    toast(error.message)
  }
}

async function toggleAdminPlan() {
  if (!state.selectedAdminPlan) return
  const action = state.selectedAdminPlan.enabled ? 'disable' : 'enable'
  try {
    const result = await request(`/api/admin/recharge/plans/${state.selectedAdminPlan.id}/${action}`, {
      method: 'POST',
    })
    state.selectedAdminPlan = result.plan
    toast(action === 'enable' ? '方案已启用' : '方案已停用')
    await refreshEverything()
  } catch (error) {
    toast(error.message)
  }
}

function applyAdminFilters() {
  state.adminFilters.status = document.querySelector('#adminRechargeStatusFilter')?.value || 'all'
  state.adminFilters.q = document.querySelector('#adminRechargeSearch')?.value.trim() || ''
  refreshAdminData().catch((error) => toast(error.message))
}

function clearAdminFilters() {
  state.adminFilters = { status: 'all', q: '' }
  refreshAdminData().catch((error) => toast(error.message))
}

async function loadAdminOrder(orderId) {
  const result = await request(`/api/admin/recharge/orders/${orderId}`)
  state.selectedAdminOrder = result.order
}

async function selectAdminOrder(orderId) {
  if (state.selectedAdminOrder?.id === orderId) {
    state.selectedAdminOrder = null
    renderAll()
    return
  }

  try {
    await loadAdminOrder(orderId)
    renderAll()
  } catch (error) {
    toast(error.message)
  }
}

async function deleteUserOrder(event, orderId) {
  event.preventDefault()
  event.stopPropagation()
  if (!orderId) return
  const ok = window.confirm(`确定删除充值历史订单 ${orderId}？`)
  if (!ok) return
  try {
    await request(`/api/recharge/orders/${orderId}`, { method: 'DELETE' })
    if (state.selectedOrder?.id === orderId) state.selectedOrder = null
    toast('充值历史已删除')
    await refreshUserData()
  } catch (error) {
    toast(error.message)
  }
}

async function deleteAdminOrder(event, orderId) {
  event.preventDefault()
  event.stopPropagation()
  if (!orderId) return
  const ok = window.confirm(`确定删除充值订单 ${orderId}？`)
  if (!ok) return
  try {
    await request(`/api/admin/recharge/orders/${orderId}`, { method: 'DELETE' })
    if (state.selectedAdminOrder?.id === orderId) state.selectedAdminOrder = null
    toast('充值订单已删除')
    await refreshAdminData()
  } catch (error) {
    toast(error.message)
  }
}

async function approveSelectedOrder() {
  if (!state.selectedAdminOrder) return
  const ok = window.confirm(`确定审核通过订单 ${state.selectedAdminOrder.id} 并发放余额？`)
  if (!ok) return
  const note = document.querySelector('#adminRechargeReviewNote')?.value.trim() || ''
  try {
    const result = await request(`/api/admin/recharge/orders/${state.selectedAdminOrder.id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    })
    state.selectedAdminOrder = result.order
    toast('充值已审核并发放')
    await refreshEverything()
  } catch (error) {
    if (error.data?.order) state.selectedAdminOrder = error.data.order
    toast(error.message)
    await refreshEverything()
  }
}

async function rejectSelectedOrder() {
  if (!state.selectedAdminOrder) return
  const reason = document.querySelector('#adminRechargeRejectReason')?.value.trim() || ''
  if (!reason) {
    toast('请填写拒绝原因')
    return
  }
  try {
    const result = await request(`/api/admin/recharge/orders/${state.selectedAdminOrder.id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    })
    state.selectedAdminOrder = result.order
    toast('充值订单已拒绝')
    await refreshEverything()
  } catch (error) {
    toast(error.message)
  }
}

async function retrySelectedOrder() {
  if (!state.selectedAdminOrder) return
  const ok = window.confirm(`确定重试发放订单 ${state.selectedAdminOrder.id}？`)
  if (!ok) return
  const note = document.querySelector('#adminRechargeReviewNote')?.value.trim() || ''
  try {
    const result = await request(`/api/admin/recharge/orders/${state.selectedAdminOrder.id}/retry-credit`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    })
    state.selectedAdminOrder = result.order
    toast('已重新发放')
    await refreshEverything()
  } catch (error) {
    if (error.data?.order) state.selectedAdminOrder = error.data.order
    toast(error.message)
    await refreshEverything()
  }
}

function connectEvents() {
  if (state.eventsSource) return
  const source = new EventSource(apiUrl('/api/events'))
  source.addEventListener('recharge_event', () => {
    refreshCurrentData().catch((error) => console.warn('recharge auto-refresh failed', error))
  })
  source.addEventListener('error', () => {})
  state.eventsSource = source
}

function startRefreshPolling() {
  if (state.refreshInterval) return
  state.refreshInterval = window.setInterval(() => {
    refreshCurrentData().catch((error) => console.warn('recharge polling refresh failed', error))
  }, refreshIntervalMs)
}

function closeLiveUpdates() {
  if (state.eventsSource) {
    state.eventsSource.close()
    state.eventsSource = null
  }
  if (state.refreshInterval) {
    window.clearInterval(state.refreshInterval)
    state.refreshInterval = null
  }
}

function bindLiveUpdatesCleanup() {
  if (state.liveUpdatesCleanupBound) return
  window.addEventListener('beforeunload', closeLiveUpdates, { once: true })
  state.liveUpdatesCleanupBound = true
}

async function init() {
  applyInitialTheme()
  renderThemeToggle(els.themeToggle)
  els.themeToggle?.addEventListener('click', () => toggleTheme(els.themeToggle))
  try {
    state.session = await loadSession()
    renderSession()
    await refreshEverything()
    connectEvents()
    startRefreshPolling()
    bindLiveUpdatesCleanup()
  } catch (error) {
    els.rechargeContent.innerHTML = `
      <div class="detail-placeholder error">
        <div>
          <span class="empty-icon">!</span>
          <h3>充值系统载入失败</h3>
          <p>${escapeHTML(error.message)}</p>
        </div>
      </div>
    `
    toast(error.message)
  }
}

init()
