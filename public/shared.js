const forwardedApiParams = new Set([
  'token',
  'theme',
  'lang',
  'ui_mode',
  'src_host',
  'src_url',
])

export const allowedImageTypes = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
])

export const maxImageSize = 10 * 1024 * 1024

export function iframeQueryParams(search = window.location.search) {
  return new URLSearchParams(search)
}

export function basePath(pathname = window.location.pathname) {
  return pathname === '/ticket-system' || pathname.startsWith('/ticket-system/') ? '/ticket-system' : ''
}

function prefixedPath(path, pathname = window.location.pathname) {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${basePath(pathname)}${normalizedPath}`
}

function forwardedSearchParams(search) {
  const params = new URLSearchParams()
  for (const [key, value] of iframeQueryParams(search).entries()) {
    if (!forwardedApiParams.has(key)) continue
    params.set(key, value)
  }
  return params
}

export function assetUrl(path, pathname = window.location.pathname) {
  return prefixedPath(path, pathname)
}

export function pageUrl(path, options = {}) {
  const pathname = options.pathname ?? window.location.pathname
  const url = new URL(prefixedPath(path, pathname), window.location.origin)
  for (const [key, value] of forwardedSearchParams(options.search ?? window.location.search).entries()) {
    url.searchParams.set(key, value)
  }
  return url.toString()
}

export function apiUrl(path, query = {}, search = window.location.search, pathname = window.location.pathname) {
  const url = new URL(prefixedPath(path, pathname), window.location.origin)
  for (const [key, value] of forwardedSearchParams(search).entries()) {
    url.searchParams.set(key, value)
  }
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      url.searchParams.set(key, String(value))
    }
  }
  return url.toString()
}

export async function request(path, options = {}) {
  const res = await fetch(apiUrl(path, options.query), {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    body: options.body,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const error = new Error(data.error || data.message || '请求失败')
    error.data = data
    error.status = res.status
    throw error
  }
  return data
}

export function initialTheme(search = window.location.search, storage = window.localStorage) {
  const params = iframeQueryParams(search)
  return storage.getItem('ticket-theme') || params.get('theme') || 'light'
}

export function applyInitialTheme(options = {}) {
  const root = options.root || document.documentElement
  root.classList.toggle('dark', initialTheme(options.search, options.storage) === 'dark')
}

export function isDarkMode(root = document.documentElement) {
  return root.classList.contains('dark')
}

export function renderThemeToggle(toggle, root = document.documentElement) {
  if (!toggle) return
  toggle.title = isDarkMode(root) ? '切换亮色模式' : '切换暗黑模式'
  toggle.setAttribute('aria-label', toggle.title)
}

export function toggleTheme(toggle, options = {}) {
  const root = options.root || document.documentElement
  const storage = options.storage || window.localStorage
  const nextDark = !isDarkMode(root)
  root.classList.toggle('dark', nextDark)
  storage.setItem('ticket-theme', nextDark ? 'dark' : 'light')
  renderThemeToggle(toggle, root)
}

export function showToast(toastElement, message, options = {}) {
  if (!toastElement) return
  toastElement.textContent = message
  toastElement.classList.remove('hidden')
  window.clearTimeout(showToast.timer)
  showToast.timer = window.setTimeout(() => toastElement.classList.add('hidden'), options.duration || 2600)
}

export function escapeHTML(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} KiB`
  return `${bytes} B`
}

export function formatDate(value) {
  if (!value) return '-'
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

export function formatMoney(amount, currency) {
  const numeric = Number(amount)
  const text = Number.isFinite(numeric)
    ? new Intl.NumberFormat('zh-CN', {
      minimumFractionDigits: Number.isInteger(numeric) ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(numeric)
    : String(amount || '-')
  return `${text} ${currency || 'CNY'}`
}

export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.addEventListener('load', () => resolve(reader.result))
    reader.addEventListener('error', () => reject(new Error('图片读取失败，请重试')))
    reader.readAsDataURL(file)
  })
}

export async function loadSession() {
  return request('/api/session')
}
