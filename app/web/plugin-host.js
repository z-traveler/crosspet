// Generic plugin host seam for CrossPet web pages (index.html, settings.html).
// Loads external plugin JS/CSS from https://crosspet.plugin/<dir>/web/... and
// exposes window.CrossPetPluginHost without coupling CrossPet core to any plugin.
;(function (root) {
  'use strict'

  const plugins = new Map()
  const mountedSettings = new Set()
  const loadedUrls = new Set()
  const hitSelectors = new Set()
  const pendingEvents = []
  const MAX_PENDING = 64

  let manifest = { windowId: '', page: '', plugins: [], capabilities: {} }
  let displayMode = 'pet'
  let originBadge = null
  let hostRingEnabled = true
  let sessionCardClickHandler = null
  let characterLineProvider = null
  let lastSettingsState = null

  function postToHost(msg) {
    try {
      if (root.chrome && root.chrome.webview) root.chrome.webview.postMessage(msg)
      else if (root.webkit && root.webkit.messageHandlers && root.webkit.messageHandlers.pet)
        root.webkit.messageHandlers.pet.postMessage(msg)
      else if (root.webkit && root.webkit.messageHandlers && root.webkit.messageHandlers.settings)
        root.webkit.messageHandlers.settings.postMessage(msg)
    } catch {}
  }

  function safeDoc() {
    return typeof document !== 'undefined' ? document : null
  }

  function rootClassList() {
    const doc = safeDoc()
    return doc && doc.documentElement && doc.documentElement.classList ? doc.documentElement.classList : null
  }

  function rootStyle() {
    const doc = safeDoc()
    return doc && doc.documentElement && doc.documentElement.style ? doc.documentElement.style : null
  }

  function normalizePlugin(handler) {
    if (typeof handler === 'function') return { onEvent: handler }
    return handler && typeof handler === 'object' ? handler : {}
  }

  function ensureOriginBadgeEl() {
    const doc = safeDoc()
    if (!doc || !doc.getElementById) return null
    let el = doc.getElementById('originBadge')
    if (el) return el
    const foot = doc.getElementById('foot')
    if (!foot || !doc.createElement) return null
    el = doc.createElement('div')
    el.id = 'originBadge'
    el.className = 'hidden'
    const dot = doc.createElement('span')
    dot.className = 'origin-dot'
    dot.textContent = '\u25cf'
    const name = doc.createElement('span')
    name.className = 'origin-name'
    el.appendChild(dot)
    el.appendChild(name)
    const quota = doc.getElementById('quota')
    if (quota && typeof foot.insertBefore === 'function' && quota.parentNode === foot) foot.insertBefore(el, quota)
    else foot.appendChild(el)
    return el
  }

  function renderOriginBadge() {
    const style = rootStyle()
    const cls = rootClassList()
    const color = originBadge && typeof originBadge.color === 'string' ? originBadge.color.trim() : ''
    const showRing = !!color && hostRingEnabled && originBadge.showRing !== false
    if (style) {
      if (color) style.setProperty('--host-color', color)
      else if (typeof style.removeProperty === 'function') style.removeProperty('--host-color')
    }
    if (cls) cls.toggle('has-host-color', showRing)

    const el = ensureOriginBadgeEl()
    if (!el) return
    const name = originBadge && typeof originBadge.name === 'string' ? originBadge.name.trim() : ''
    if (!name) {
      el.classList.add('hidden')
      if (el.dataset) el.dataset.originId = ''
      return
    }
    const nameEl = (el.querySelector && el.querySelector('.origin-name')) || el.children[1]
    if (nameEl) nameEl.textContent = name
    if (el.dataset) el.dataset.originId = originBadge.id ? String(originBadge.id) : ''
    el.classList.remove('hidden')
  }

  function setOriginBadge(badge) {
    originBadge = badge && typeof badge === 'object' ? { ...badge } : null
    renderOriginBadge()
    for (const p of plugins.values()) {
      if (typeof p.onOriginBadge === 'function') {
        try { p.onOriginBadge(originBadge) } catch {}
      }
    }
  }

  function setHostRing(enabled) {
    hostRingEnabled = !!enabled
    renderOriginBadge()
  }

  function setDisplayMode(mode) {
    const next = mode === 'compact' ? 'compact' : 'pet'
    displayMode = next
    const cls = rootClassList()
    if (cls) cls.toggle('omni-compact', next === 'compact')
    for (const p of plugins.values()) {
      if (typeof p.onDisplayMode === 'function') {
        try { p.onDisplayMode(next) } catch {}
      }
    }
  }

  function registerHitSelector(selector) {
    if (typeof selector === 'string' && selector.trim()) hitSelectors.add(selector.trim())
  }

  function unregisterHitSelector(selector) {
    if (typeof selector === 'string') hitSelectors.delete(selector.trim())
  }

  function isInteractiveTarget(target) {
    const el = target && target.nodeType === 3 ? target.parentElement : target
    if (!el || typeof el.closest !== 'function') return false
    try {
      if (el.closest('[data-plugin-interactive]')) return true
      for (const sel of hitSelectors) {
        if (el.closest(sel)) return true
      }
    } catch {}
    return false
  }

  function collectHitRects(out, mapRect) {
    const doc = safeDoc()
    if (!doc || !doc.querySelectorAll || hitSelectors.size === 0) return
    const seen = new Set()
    const hasCS = typeof root.getComputedStyle === 'function'
    for (const sel of hitSelectors) {
      let nodes
      try { nodes = doc.querySelectorAll(sel) } catch { continue }
      for (const el of nodes) {
        if (!el || seen.has(el)) continue
        seen.add(el)
        if (el.classList && (el.classList.contains('hidden') || el.classList.contains('hide'))) continue
        if (hasCS) {
          let cs = null
          try { cs = root.getComputedStyle(el) } catch {}
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) continue
        }
        if (typeof el.getBoundingClientRect !== 'function') continue
        let r
        try {
          const raw = el.getBoundingClientRect()
          r = typeof mapRect === 'function' ? mapRect(raw, el) : raw
        } catch { continue }
        if (!r || r.width < 1 || r.height < 1) continue
        out.push([Math.round(r.left - 2), Math.round(r.top - 2), Math.round(r.width + 4), Math.round(r.height + 4)])
      }
    }
  }

  function onSessionCardClick(handler) {
    sessionCardClickHandler = typeof handler === 'function' ? handler : null
    const cls = rootClassList()
    if (cls) cls.toggle('plugin-scard-clickable', !!sessionCardClickHandler)
  }

  function handleSessionCardClick(sessionId, session, meta) {
    if (!sessionCardClickHandler) return false
    try {
      sessionCardClickHandler({
        sessionId,
        characterId: meta && meta.charId ? meta.charId : '',
        session: session || null,
        origin: originBadge ? { ...originBadge } : null,
        role: meta && meta.role ? meta.role : 'main',
        roleInfo: meta && meta.roleInfo ? meta.roleInfo : null,
      })
      return true
    } catch {
      return false
    }
  }

  function dispatch(eventName, payload) {
    if (plugins.size === 0) {
      if (pendingEvents.length >= MAX_PENDING) pendingEvents.shift()
      pendingEvents.push([eventName, payload])
      return
    }
    for (const p of plugins.values()) {
      if (typeof p.onEvent === 'function') {
        try { p.onEvent(eventName, payload) } catch {}
      }
    }
  }

  function mountPluginSettings(id, plugin, state) {
    const doc = safeDoc()
    if (!doc || !doc.getElementById) return
    const card = doc.getElementById('pluginSettingsCard')
    if (!card) return
    if (!mountedSettings.has(id) && typeof plugin.onMountSettings === 'function') {
      mountedSettings.add(id)
      try { plugin.onMountSettings(card, state) } catch {}
    }
    if (typeof plugin.onState === 'function') {
      try { plugin.onState(state) } catch {}
    }
  }

  function register(id, handler) {
    if (!id) return
    const key = String(id)
    const plugin = normalizePlugin(handler)
    plugins.set(key, plugin)
    if (pendingEvents.length && typeof plugin.onEvent === 'function') {
      const queued = pendingEvents.splice(0, pendingEvents.length)
      for (const [ev, data] of queued) {
        try { plugin.onEvent(ev, data) } catch {}
      }
    }
    if (originBadge && typeof plugin.onOriginBadge === 'function') {
      try { plugin.onOriginBadge(originBadge) } catch {}
    }
    if (displayMode !== 'pet' && typeof plugin.onDisplayMode === 'function') {
      try { plugin.onDisplayMode(displayMode) } catch {}
    }
    if (lastSettingsState) mountPluginSettings(key, plugin, lastSettingsState)
  }

  function applySettingsState(state) {
    lastSettingsState = state || null
    const doc = safeDoc()
    if (!doc) return
    const caps = (state && state.pluginCaps) || (manifest && manifest.capabilities) || {}

    const hideAi = !!caps.disableNativeIntegrations
    const aiBtn = doc.querySelector && doc.querySelector('#tabs [data-tab="ai"]')
    const aiCard = doc.getElementById && doc.getElementById('integrateCard')
    if (aiBtn && aiBtn.classList) aiBtn.classList.toggle('hidden', hideAi)
    if (aiCard && aiCard.classList) aiCard.classList.toggle('hidden', hideAi)
    if (hideAi && aiBtn && aiBtn.classList && aiBtn.classList.contains('on') && typeof root.showTab === 'function') {
      root.showTab('look')
    }

    const hasTab = !!caps.hasSettingsTab
    const pluginBtn = doc.getElementById && doc.getElementById('pluginTabBtn')
    const pluginCard = doc.getElementById && doc.getElementById('pluginSettingsCard')
    if (pluginBtn) {
      if (caps.settingsTabTitle) pluginBtn.textContent = String(caps.settingsTabTitle)
      if (pluginBtn.classList) pluginBtn.classList.toggle('hidden', !hasTab)
    }
    if (pluginCard && pluginCard.classList) pluginCard.classList.toggle('hidden', !hasTab)
    if (!hasTab && pluginBtn && pluginBtn.classList && pluginBtn.classList.contains('on') && typeof root.showTab === 'function') {
      root.showTab('look')
    }

    const hideLocalQuota = !!caps.disableLocalQuota
    if (doc.querySelector) {
      const toggleItem = sel => {
        const input = doc.querySelector(sel)
        const item = input && typeof input.closest === 'function' ? input.closest('.item') : null
        if (item && item.classList) item.classList.toggle('hidden', hideLocalQuota)
      }
      toggleItem('input[data-key="gptQuota"]')
      toggleItem('input[data-key="agyQuota"]')
      toggleItem('input[data-key="dsQuota"]')
      const agyModeRow = doc.getElementById && doc.getElementById('agyQuotaModeRow')
      if (agyModeRow && agyModeRow.classList) agyModeRow.classList.toggle('hidden', hideLocalQuota || state?.agyQuota === false)
    }

    const hideUpdate = !!caps.disableUpstreamUpdate
    const checkBtn = doc.querySelector && doc.querySelector('[data-action="checkUpdate"]')
    const updateRow = checkBtn && typeof checkBtn.closest === 'function' ? checkBtn.closest('.item') : null
    if (updateRow && updateRow.classList) updateRow.classList.toggle('hidden', hideUpdate)

    for (const [id, plugin] of plugins.entries()) mountPluginSettings(id, plugin, state)
  }

  function loadCss(url) {
    const doc = safeDoc()
    if (!doc || !url || loadedUrls.has(url)) return
    const parent = doc.head || doc.documentElement || doc.body
    if (!parent || !doc.createElement) return
    loadedUrls.add(url)
    const link = doc.createElement('link')
    link.rel = 'stylesheet'
    link.href = url
    parent.appendChild(link)
  }

  function loadScript(url) {
    const doc = safeDoc()
    if (!doc || !url || loadedUrls.has(url)) return Promise.resolve()
    const parent = doc.body || doc.head || doc.documentElement
    if (!parent || !doc.createElement) return Promise.resolve()
    loadedUrls.add(url)
    return new Promise(resolve => {
      const s = doc.createElement('script')
      s.src = url
      s.async = false
      s.onload = () => resolve()
      s.onerror = () => resolve()
      parent.appendChild(s)
    })
  }

  function boot(config) {
    const doc = safeDoc()
    const detectedPage = doc && doc.getElementById && doc.getElementById('tabs') ? 'settings' : 'index'
    manifest = {
      windowId: (config && config.windowId) || 'main',
      page: (config && config.page) || detectedPage,
      plugins: Array.isArray(config && config.plugins) ? config.plugins : [],
      capabilities: (config && config.capabilities) || {},
    }
    api.manifest = manifest

    const pageKey = manifest.page === 'settings' ? 'settings' : 'index'
    const jsQueue = []
    for (const p of manifest.plugins) {
      const assets = p && p.web && p.web[pageKey]
      if (!assets) continue
      if (Array.isArray(assets.css)) {
        for (const cssUrl of assets.css) loadCss(cssUrl)
      }
      if (Array.isArray(assets.js)) {
        for (const jsUrl of assets.js) jsQueue.push(jsUrl)
      }
    }

    let chain = Promise.resolve()
    for (const url of jsQueue) chain = chain.then(() => loadScript(url))
    return chain.then(() => {
      for (const p of plugins.values()) {
        if (typeof p.onReady === 'function') {
          try { p.onReady(manifest) } catch {}
        }
      }
      if (lastSettingsState) applySettingsState(lastSettingsState)
      postToHost({ pluginReady: true, windowId: manifest.windowId })
    })
  }

  function postAction(action, data) {
    const msg = data && typeof data === 'object' ? { ...data } : (data !== undefined ? { payload: data } : {})
    msg.pluginAction = action
    if (manifest.windowId && !msg.windowId) msg.windowId = manifest.windowId
    postToHost(msg)
  }

  function refreshHitRects() {
    postToHost({ updateHitRects: true })
  }

  function setCharacterLineProvider(fn) {
    characterLineProvider = typeof fn === 'function' ? fn : null
  }

  function getCharacterLines(pose) {
    if (!characterLineProvider) return { charId: '', lines: [] }
    try {
      const res = characterLineProvider(String(pose || ''))
      if (res && typeof res === 'object') {
        return {
          charId: typeof res.charId === 'string' ? res.charId : '',
          lines: Array.isArray(res.lines) ? res.lines.filter(x => typeof x === 'string' && x.trim()) : [],
        }
      }
    } catch {}
    return { charId: '', lines: [] }
  }

  const api = {
    manifest,
    boot,
    register,
    dispatch,
    registerHitSelector,
    unregisterHitSelector,
    isInteractiveTarget,
    collectHitRects,
    setOriginBadge,
    getOriginBadge: () => originBadge,
    setHostRing,
    setDisplayMode,
    getDisplayMode: () => displayMode,
    onSessionCardClick,
    hasSessionCardClick: () => !!sessionCardClickHandler,
    handleSessionCardClick,
    applySettingsState,
    postAction,
    send: postToHost,
    refreshHitRects,
    setCharacterLineProvider,
    getCharacterLines,
  }

  root.CrossPetPluginHost = api
  if (typeof module !== 'undefined') module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
