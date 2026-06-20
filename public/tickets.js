import {
  allowedImageTypes,
  apiUrl,
  applyInitialTheme,
  escapeHTML,
  formatBytes,
  formatDate,
  loadSession,
  maxImageSize,
  readFileAsDataUrl,
  renderThemeToggle,
  request,
  showToast,
  toggleTheme,
} from './shared.js'

const ticketStorageKey = 'ticket-page-selected-ticket-id'
const pageSize = 20
const emojiChoices = ['好的', '已补充', '谢谢', '请协助确认', '已复现', '收到']

const labels = {
  status: {
    open: '待处理',
    answered: '已回复',
    closed: '已关闭',
  },
  category: {
    account: '账号问题',
    billing: '充值/订阅',
    api: 'API 使用',
    bug: '故障反馈',
    general: '其他',
  },
  priority: {
    high: '较急',
    normal: '普通',
    low: '不急',
  },
  event: {
    created: '创建工单',
    message: '新增回复',
    status_changed: '修改状态',
    imported: '导入工单',
  },
}

const state = {
  session: null,
  tickets: [],
  selectedTicketId: window.localStorage.getItem(ticketStorageKey) || '',
  selectedTicket: null,
  page: 1,
  total: 0,
  loading: false,
  detailLoading: false,
  composerOpen: false,
  adminToolsOpen: false,
  mobileListOpen: true,
  mobileToolsOpen: false,
  filters: {
    status: 'all',
    category: 'all',
    priority: 'all',
    q: '',
    user_id: '',
  },
  summary: null,
  replyImages: [],
  events: null,
}

const els = {
  adminFilters: document.querySelector('#adminFilters'),
  adminToolsPanel: document.querySelector('#adminToolsPanel'),
  adminToolsToggle: document.querySelector('#adminToolsToggle'),
  applyFiltersBtn: document.querySelector('#applyFiltersBtn'),
  categoryInput: document.querySelector('#categoryInput'),
  clearFiltersBtn: document.querySelector('#clearFiltersBtn'),
  composerPanel: document.querySelector('#composerPanel'),
  contentInput: document.querySelector('#contentInput'),
  emptyState: document.querySelector('#emptyState'),
  filterCategory: document.querySelector('#filterCategory'),
  filterPriority: document.querySelector('#filterPriority'),
  filterSearch: document.querySelector('#filterSearch'),
  filterStatus: document.querySelector('#filterStatus'),
  filterUserId: document.querySelector('#filterUserId'),
  mainShell: document.querySelector('#mainShell'),
  newTicketToggle: document.querySelector('#newTicketToggle'),
  nextPageBtn: document.querySelector('#nextPageBtn'),
  pageInfo: document.querySelector('#pageInfo'),
  pagination: document.querySelector('#pagination'),
  prevPageBtn: document.querySelector('#prevPageBtn'),
  priorityInput: document.querySelector('#priorityInput'),
  refreshBtn: document.querySelector('#refreshBtn'),
  selectedTicketContext: document.querySelector('#selectedTicketContext'),
  sessionPill: document.querySelector('#sessionPill'),
  summaryCards: document.querySelector('#summaryCards'),
  themeToggle: document.querySelector('#themeToggle'),
  ticketBoard: document.querySelector('#ticketBoard'),
  ticketDetail: document.querySelector('#ticketDetail'),
  ticketForm: document.querySelector('#ticketForm'),
  ticketList: document.querySelector('#ticketList'),
  ticketListHint: document.querySelector('#ticketListHint'),
  ticketListTitle: document.querySelector('#ticketListTitle'),
  titleInput: document.querySelector('#titleInput'),
  toast: document.querySelector('#toast'),
}

function isAdmin() {
  return Boolean(state.session?.is_admin)
}

function toast(message) {
  showToast(els.toast, message)
}

function ticketLabel(type, value) {
  return labels[type]?.[value] || value || '-'
}

function statusBadge(status) {
  const cleanStatus = status || 'open'
  return `<span class="badge ${escapeHTML(cleanStatus)}">${escapeHTML(ticketLabel('status', cleanStatus))}</span>`
}

function getTicketQuery() {
  if (!isAdmin()) return { page: state.page, page_size: pageSize }
  return {
    page: state.page,
    page_size: pageSize,
    status: state.filters.status,
    category: state.filters.category,
    priority: state.filters.priority,
    q: state.filters.q,
    user_id: state.filters.user_id,
  }
}

function selectedTicketStillVisible() {
  return state.tickets.some((ticket) => ticket.id === state.selectedTicketId)
}

function setSelectedTicket(ticketId, options = {}) {
  state.selectedTicketId = ticketId || ''
  if (state.selectedTicketId) {
    window.localStorage.setItem(ticketStorageKey, state.selectedTicketId)
  } else {
    window.localStorage.removeItem(ticketStorageKey)
  }
  if (options.openDetailOnMobile) state.mobileListOpen = false
}

function renderSession() {
  if (!state.session) {
    els.sessionPill.textContent = '正在载入'
    return
  }
  const role = isAdmin() ? '管理员' : '用户'
  els.sessionPill.textContent = `${role} · ${state.session.user_name || state.session.user_id}`
  els.mainShell.classList.toggle('admin-mode', isAdmin())
  els.ticketListTitle.textContent = isAdmin() ? '工单队列' : '我的工单'
  els.ticketListHint.textContent = isAdmin()
    ? '按状态、分类、优先级或用户信息筛选工单。'
    : '查看处理进度并继续补充信息。'
  els.adminToolsToggle.classList.toggle('hidden', !isAdmin())
  els.newTicketToggle.textContent = state.composerOpen ? '收起新建' : '新建工单'
}

function renderMobileNav() {
  let nav = document.querySelector('#mobileWorkbenchNav')
  if (!nav) {
    nav = document.createElement('div')
    nav.id = 'mobileWorkbenchNav'
    nav.className = 'mobile-workbench-nav'
    els.ticketBoard.prepend(nav)
  }
  nav.innerHTML = `
    <button class="ghost-btn compact" id="mobileListToggle" type="button">${state.mobileListOpen ? '收起列表' : '查看列表'}</button>
    <button class="ghost-btn compact" id="mobileToolsToggle" type="button">${state.mobileToolsOpen || state.composerOpen || state.adminToolsOpen ? '收起工具' : '工具/新建'}</button>
  `
  nav.querySelector('#mobileListToggle').addEventListener('click', () => {
    state.mobileListOpen = !state.mobileListOpen
    renderShellState()
  })
  nav.querySelector('#mobileToolsToggle').addEventListener('click', () => {
    const open = !(state.mobileToolsOpen || state.composerOpen || state.adminToolsOpen)
    state.mobileToolsOpen = open
    state.composerOpen = open && state.composerOpen
    state.adminToolsOpen = isAdmin() && open
    renderShellState()
  })
}

function renderShellState() {
  renderSession()
  renderMobileNav()
  els.composerPanel.classList.toggle('hidden', !state.composerOpen)
  const showAdminTools = isAdmin() && state.adminToolsOpen
  els.adminToolsPanel.classList.toggle('hidden', !showAdminTools)
  els.adminFilters.classList.toggle('hidden', !showAdminTools)
  els.summaryCards.classList.toggle('hidden', !showAdminTools)
  els.ticketBoard.classList.toggle('mobile-list-open', state.mobileListOpen)
  els.ticketBoard.classList.toggle('mobile-tools-open', state.mobileToolsOpen || state.composerOpen || showAdminTools)
  els.ticketBoard.classList.toggle('detail-collapsed-board', false)
  els.adminToolsToggle.textContent = showAdminTools ? '收起工具' : '管理工具'
}

function renderSummary() {
  if (!isAdmin() || !state.summary) {
    els.summaryCards.innerHTML = ''
    return
  }
  const cards = [
    ['总工单', state.summary.total],
    ['今日新增', state.summary.today_created],
    ['用户数', state.summary.users],
    ['待处理', state.summary.open],
    ['已回复', state.summary.answered],
    ['已关闭', state.summary.closed],
  ]
  els.summaryCards.innerHTML = cards.map(([label, value]) => `
    <article class="summary-card">
      <span>${escapeHTML(label)}</span>
      <strong>${Number(value || 0)}</strong>
    </article>
  `).join('')
}

function renderTickets() {
  els.ticketList.innerHTML = state.tickets.map((ticket) => {
    const active = ticket.id === state.selectedTicketId ? ' active' : ''
    const owner = isAdmin()
      ? ` · ${escapeHTML(ticket.user_name || ticket.user_id)}${ticket.user_email ? ` · ${escapeHTML(ticket.user_email)}` : ''}`
      : ''
    return `
      <button class="ticket-item${active}" type="button" data-ticket-id="${escapeHTML(ticket.id)}">
        <span class="ticket-row">
          <span class="ticket-title">${escapeHTML(ticket.title)}</span>
          ${statusBadge(ticket.status)}
        </span>
        <span class="ticket-meta">
          ${escapeHTML(ticketLabel('category', ticket.category))} · ${escapeHTML(ticketLabel('priority', ticket.priority))} · ${ticket.message_count || 0} 条消息${owner}<br />
          更新于 ${escapeHTML(formatDate(ticket.updated_at))}
        </span>
      </button>
    `
  }).join('')
  for (const item of els.ticketList.querySelectorAll('.ticket-item')) {
    item.addEventListener('click', () => {
      setSelectedTicket(item.dataset.ticketId, { openDetailOnMobile: true })
      renderTickets()
      renderShellState()
      loadTicketDetail(item.dataset.ticketId)
    })
  }
  els.emptyState.classList.toggle('hidden', state.loading || state.tickets.length > 0)
  const pageCount = Math.max(1, Math.ceil(state.total / pageSize))
  els.pagination.classList.toggle('hidden', state.total <= pageSize)
  els.pageInfo.textContent = `第 ${state.page} / ${pageCount} 页`
  els.prevPageBtn.disabled = state.page <= 1
  els.nextPageBtn.disabled = state.page >= pageCount
}

function renderPlaceholder(title = '选择一个工单', message = '左侧选择工单后，可查看消息记录、回复或关闭。', error = false) {
  els.ticketDetail.innerHTML = `
    <div class="detail-placeholder${error ? ' error' : ''}">
      <h3>${escapeHTML(title)}</h3>
      <p>${escapeHTML(message)}</p>
    </div>
  `
  els.selectedTicketContext.innerHTML = ''
}

function renderImage(image) {
  if (image.expired) {
    return `<div class="message-image-expired">图片已过期<br />${escapeHTML(image.original_name || image.id)}</div>`
  }
  const url = apiUrl(image.url)
  return `
    <a class="message-image-link" href="${escapeHTML(url)}" target="_blank" rel="noreferrer">
      <img src="${escapeHTML(url)}" alt="${escapeHTML(image.original_name || '工单图片')}" loading="lazy" />
    </a>
  `
}

function renderMessages(ticket) {
  return ticket.messages.map((message) => {
    const own = String(message.author_id) === String(state.session?.user_id) ? ' own' : ''
    const role = message.author_role === 'admin' ? '管理员' : '用户'
    const body = message.body ? `<div class="message-content">${escapeHTML(message.body)}</div>` : ''
    const images = Array.isArray(message.images) && message.images.length
      ? `<div class="message-images">${message.images.map(renderImage).join('')}</div>`
      : ''
    return `
      <article class="message${own}">
        <div class="message-head">
          <span>${escapeHTML(message.author_name || role)} · ${role}</span>
          <span>${escapeHTML(formatDate(message.created_at))}</span>
        </div>
        ${body}
        ${images}
      </article>
    `
  }).join('')
}

function renderEvents(ticket) {
  const events = Array.isArray(ticket.events) ? ticket.events : []
  if (!events.length) return '<p class="muted-copy">暂无时间线。</p>'
  return events.map((event) => `
    <div class="timeline-item">
      <span>${escapeHTML(formatDate(event.created_at))}</span>
      <strong>${escapeHTML(labels.event[event.event_type] || event.event_type)}</strong>
      <p>${escapeHTML(event.note || `${ticketLabel('status', event.from_status)} → ${ticketLabel('status', event.to_status)}`)}</p>
    </div>
  `).join('')
}

function renderStatusActions(ticket) {
  if (!isAdmin()) return ''
  return `
    <div class="status-actions" aria-label="工单状态操作">
      <button class="status-btn" type="button" data-status="open" ${ticket.status === 'open' ? 'disabled' : ''}>标记待处理</button>
      <button class="status-btn" type="button" data-status="answered" ${ticket.status === 'answered' ? 'disabled' : ''}>标记已回复</button>
      <button class="status-btn" type="button" data-status="closed" ${ticket.status === 'closed' ? 'disabled' : ''}>关闭工单</button>
    </div>
  `
}

function renderReplyBox(ticket) {
  const disabled = ticket.status === 'closed' && !isAdmin()
  return `
    <form id="replyForm" class="reply-box">
      <textarea id="replyInput" maxlength="5000" placeholder="${disabled ? '工单已关闭，无法继续回复' : '输入回复内容，或上传图片补充说明'}" ${disabled ? 'disabled' : ''}></textarea>
      <div class="reply-image-tools">
        <label class="reply-image-picker">
          <span>添加图片</span>
          <small>PNG/JPG/WebP/GIF，单张不超过 ${formatBytes(maxImageSize)}</small>
          <input class="reply-image-input" id="replyImageInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple ${disabled ? 'disabled' : ''} />
        </label>
        <div class="reply-emoji-wrap">
          <button class="ghost-btn compact reply-emoji-toggle" id="emojiToggle" type="button" ${disabled ? 'disabled' : ''}>快捷短语</button>
          <div class="reply-emoji-picker hidden" id="emojiPicker">
            ${emojiChoices.map((choice) => `<button class="reply-emoji-option" type="button" data-emoji="${escapeHTML(choice)}">${escapeHTML(choice)}</button>`).join('')}
          </div>
        </div>
      </div>
      <div class="reply-image-previews" id="replyImagePreviews"></div>
      <div class="reply-actions">
        <button class="primary-btn" type="submit" ${disabled ? 'disabled' : ''}>发送回复</button>
      </div>
    </form>
  `
}

function renderDetail(ticket) {
  if (!ticket) {
    renderPlaceholder()
    return
  }
  els.ticketDetail.innerHTML = `
    <header class="detail-head">
      <div class="detail-head-main">
        <div class="detail-title-wrap">
          <h3>${escapeHTML(ticket.title)}</h3>
          <p class="detail-sub">
            #${escapeHTML(ticket.id)} · ${escapeHTML(ticketLabel('category', ticket.category))} · ${escapeHTML(ticketLabel('priority', ticket.priority))} · 创建于 ${escapeHTML(formatDate(ticket.created_at))}
          </p>
        </div>
        <div class="detail-actions">
          ${statusBadge(ticket.status)}
        </div>
      </div>
      ${renderStatusActions(ticket)}
    </header>
    <div class="detail-body">
      <div class="messages">${renderMessages(ticket)}</div>
    </div>
    ${renderReplyBox(ticket)}
  `
  renderReplyImagePreviews()
  bindDetailEvents(ticket)
  renderContext(ticket)
}

function renderContext(ticket) {
  els.selectedTicketContext.innerHTML = `
    <section class="panel selected-context-panel">
      <div class="panel-header compact-panel-header">
        <div>
          <h2>工单信息</h2>
          <p>${isAdmin() ? '管理员上下文与删除操作。' : '当前工单处理信息。'}</p>
        </div>
      </div>
      <div class="selected-context-stack">
        <article class="info-card">
          <h4>基础信息</h4>
          <dl>
            <dt>状态</dt><dd>${escapeHTML(ticketLabel('status', ticket.status))}</dd>
            <dt>分类</dt><dd>${escapeHTML(ticketLabel('category', ticket.category))}</dd>
            <dt>优先级</dt><dd>${escapeHTML(ticketLabel('priority', ticket.priority))}</dd>
            <dt>消息</dt><dd>${ticket.message_count || ticket.messages?.length || 0} 条</dd>
            <dt>用户</dt><dd>${escapeHTML(ticket.user_name || ticket.user_id)}${ticket.user_email ? `<br />${escapeHTML(ticket.user_email)}` : ''}</dd>
            <dt>更新</dt><dd>${escapeHTML(formatDate(ticket.updated_at))}</dd>
          </dl>
        </article>
        <article class="timeline">
          <h4>时间线</h4>
          ${renderEvents(ticket)}
        </article>
        ${isAdmin() ? '<button class="status-btn danger" id="deleteTicketBtn" type="button">删除选中工单</button>' : ''}
      </div>
    </section>
  `
  els.selectedTicketContext.querySelector('#deleteTicketBtn')?.addEventListener('click', deleteSelectedTicket)
}

function renderReplyImagePreviews() {
  const previews = document.querySelector('#replyImagePreviews')
  if (!previews) return
  previews.innerHTML = state.replyImages.map((image, index) => `
    <div class="reply-image-preview">
      <img src="${escapeHTML(image.preview)}" alt="${escapeHTML(image.file.name)}" />
      <span class="reply-image-meta">
        <span>${escapeHTML(image.file.name)}</span>
        <small>${escapeHTML(formatBytes(image.file.size))}</small>
      </span>
      <button class="reply-image-remove" type="button" data-remove-image="${index}">移除</button>
    </div>
  `).join('')
  for (const button of previews.querySelectorAll('[data-remove-image]')) {
    button.addEventListener('click', () => {
      state.replyImages.splice(Number(button.dataset.removeImage), 1)
      renderReplyImagePreviews()
    })
  }
}

function bindDetailEvents(ticket) {
  for (const button of els.ticketDetail.querySelectorAll('[data-status]')) {
    button.addEventListener('click', () => updateTicketStatus(ticket.id, button.dataset.status))
  }
  els.ticketDetail.querySelector('#replyImageInput')?.addEventListener('change', handleReplyImages)
  els.ticketDetail.querySelector('#replyForm')?.addEventListener('submit', (event) => submitReply(event, ticket.id))
  const emojiToggle = els.ticketDetail.querySelector('#emojiToggle')
  const emojiPicker = els.ticketDetail.querySelector('#emojiPicker')
  emojiToggle?.addEventListener('click', () => emojiPicker.classList.toggle('hidden'))
  for (const option of els.ticketDetail.querySelectorAll('.reply-emoji-option')) {
    option.addEventListener('click', () => {
      const input = els.ticketDetail.querySelector('#replyInput')
      input.value = [input.value.trim(), option.dataset.emoji].filter(Boolean).join('\n')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      emojiPicker.classList.add('hidden')
    })
  }
}

async function handleReplyImages(event) {
  const files = Array.from(event.target.files || [])
  for (const file of files) {
    if (!allowedImageTypes.has(file.type)) {
      toast('图片类型不支持')
      continue
    }
    if (file.size > maxImageSize) {
      toast(`单张图片不能超过 ${formatBytes(maxImageSize)}`)
      continue
    }
    const preview = await readFileAsDataUrl(file)
    state.replyImages.push({ file, preview })
  }
  event.target.value = ''
  renderReplyImagePreviews()
}

async function imagePayload(image) {
  return {
    name: image.file.name,
    type: image.file.type,
    data: image.preview,
  }
}

async function loadTickets(options = {}) {
  state.loading = true
  renderTickets()
  try {
    if (isAdmin()) await loadSummary()
    const data = await request('/api/tickets', { query: getTicketQuery() })
    state.tickets = data.tickets || []
    state.total = Number(data.total || 0)
    state.page = Number(data.page || state.page)
    if (!selectedTicketStillVisible()) {
      const fallbackTicket = state.tickets[0]
      setSelectedTicket(fallbackTicket?.id || '')
      state.selectedTicket = null
    }
    renderSummary()
    renderTickets()
    renderShellState()
    if (state.selectedTicketId) await loadTicketDetail(state.selectedTicketId, { quiet: options.quiet })
    else renderPlaceholder()
  } catch (error) {
    toast(error.message || '工单列表载入失败')
    renderPlaceholder('工单列表载入失败', error.message || '请稍后重试', true)
  } finally {
    state.loading = false
    renderTickets()
  }
}

async function loadSummary() {
  if (!isAdmin()) return
  const data = await request('/api/admin/summary')
  state.summary = data.summary || null
}

async function loadTicketDetail(ticketId, options = {}) {
  if (!ticketId) {
    renderPlaceholder()
    return
  }
  state.detailLoading = true
  if (!options.quiet) renderPlaceholder('正在载入工单', '请稍候。')
  try {
    const data = await request(`/api/tickets/${ticketId}`)
    state.selectedTicket = data.ticket
    state.replyImages = []
    renderDetail(state.selectedTicket)
  } catch (error) {
    if (error.status === 404) {
      setSelectedTicket('')
      await loadTickets({ quiet: true })
      return
    }
    renderPlaceholder('工单详情载入失败', error.message || '请稍后重试', true)
  } finally {
    state.detailLoading = false
  }
}

async function submitTicket(event) {
  event.preventDefault()
  const body = {
    title: els.titleInput.value,
    category: els.categoryInput.value,
    priority: els.priorityInput.value,
    content: els.contentInput.value,
  }
  try {
    const data = await request('/api/tickets', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    els.ticketForm.reset()
    state.composerOpen = false
    setSelectedTicket(data.ticket.id, { openDetailOnMobile: true })
    toast('工单已提交')
    await loadTickets()
  } catch (error) {
    toast(error.message || '提交失败')
  }
}

async function submitReply(event, ticketId) {
  event.preventDefault()
  const replyInput = els.ticketDetail.querySelector('#replyInput')
  const images = await Promise.all(state.replyImages.map(imagePayload))
  try {
    const data = await request(`/api/tickets/${ticketId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ body: replyInput.value, images }),
    })
    state.selectedTicket = data.ticket
    state.replyImages = []
    toast('回复已发送')
    await loadTickets({ quiet: true })
    renderDetail(data.ticket)
  } catch (error) {
    toast(error.message || '回复失败')
  }
}

async function updateTicketStatus(ticketId, status) {
  try {
    const data = await request(`/api/tickets/${ticketId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    })
    state.selectedTicket = data.ticket
    toast('工单状态已更新')
    await loadTickets({ quiet: true })
    renderDetail(data.ticket)
  } catch (error) {
    toast(error.message || '状态更新失败')
  }
}

async function deleteSelectedTicket() {
  if (!state.selectedTicketId) return
  if (!window.confirm('确定删除选中的工单吗？此操作不可恢复。')) return
  try {
    await request(`/api/tickets/${state.selectedTicketId}`, { method: 'DELETE' })
    setSelectedTicket('')
    state.selectedTicket = null
    toast('工单已删除')
    await loadTickets()
  } catch (error) {
    toast(error.message || '删除失败')
  }
}

function applyFilters() {
  state.filters = {
    status: els.filterStatus.value,
    category: els.filterCategory.value,
    priority: els.filterPriority.value,
    q: els.filterSearch.value.trim(),
    user_id: els.filterUserId.value.trim(),
  }
  state.page = 1
  loadTickets()
}

function clearFilters() {
  els.adminFilters.reset()
  state.filters = { status: 'all', category: 'all', priority: 'all', q: '', user_id: '' }
  state.page = 1
  loadTickets()
}

function bindEvents() {
  els.themeToggle.addEventListener('click', () => toggleTheme(els.themeToggle))
  els.refreshBtn.addEventListener('click', () => loadTickets())
  els.ticketForm.addEventListener('submit', submitTicket)
  els.newTicketToggle.addEventListener('click', () => {
    state.composerOpen = !state.composerOpen
    renderShellState()
  })
  els.adminToolsToggle.addEventListener('click', () => {
    state.adminToolsOpen = !state.adminToolsOpen
    state.mobileToolsOpen = state.adminToolsOpen
    renderShellState()
  })
  els.adminFilters.addEventListener('submit', (event) => {
    event.preventDefault()
    applyFilters()
  })
  els.clearFiltersBtn.addEventListener('click', clearFilters)
  els.prevPageBtn.addEventListener('click', () => {
    if (state.page <= 1) return
    state.page -= 1
    loadTickets()
  })
  els.nextPageBtn.addEventListener('click', () => {
    if (state.page >= Math.ceil(state.total / pageSize)) return
    state.page += 1
    loadTickets()
  })
}

function subscribeEvents() {
  if (!window.EventSource) return
  const source = new EventSource(apiUrl('/api/events'))
  state.events = source
  source.addEventListener('ticket_event', async (event) => {
    const payload = JSON.parse(event.data || '{}')
    if (payload.type === 'connected') return
    if (payload.type === 'ticket_deleted' && payload.ticket_id === state.selectedTicketId) {
      setSelectedTicket('')
      state.selectedTicket = null
    }
    await loadTickets({ quiet: true })
  })
  source.addEventListener('error', () => {})
  window.addEventListener('beforeunload', () => source.close(), { once: true })
}

async function init() {
  applyInitialTheme()
  renderThemeToggle(els.themeToggle)
  bindEvents()
  renderShellState()
  try {
    state.session = await loadSession()
    renderShellState()
    await loadTickets()
    subscribeEvents()
  } catch (error) {
    els.sessionPill.textContent = '未登录'
    renderPlaceholder('无法载入会话', error.message || '请从 Sub2API 面板重新进入。', true)
    toast(error.message || '会话载入失败')
  }
}

init()
