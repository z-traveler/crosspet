// Tests for app/web/plugin-host.js and its integration in index.html & settings.html.
// Run: node vendor/crosspet/tests/plugin_host_test.cjs
'use strict'
const fs = require('fs'), path = require('path'), vm = require('vm')
const assert = require('assert')

const WEB = path.join(__dirname, '..', 'app', 'web')
const PLUGIN_HOST_JS = fs.readFileSync(path.join(WEB, 'plugin-host.js'), 'utf8')
const INDEX_HTML = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8').replace(/\r\n/g, '\n')
const SETTINGS_HTML = fs.readFileSync(path.join(WEB, 'settings.html'), 'utf8').replace(/\r\n/g, '\n')

class ClassList {
  constructor() { this.set = new Set() }
  add(...a) { a.forEach(x => this.set.add(x)) }
  remove(...a) { a.forEach(x => this.set.delete(x)) }
  contains(x) { return this.set.has(x) }
  toggle(x, force) { const on = force === undefined ? !this.set.has(x) : !!force; if (on) this.set.add(x); else this.set.delete(x); return on }
  toString() { return [...this.set].join(' ') }
}

function makeStyle() {
  const props = new Map()
  return {
    props,
    setProperty(k, v) { props.set(k, String(v)) },
    removeProperty(k) { props.delete(k) },
    getPropertyValue(k) { return props.get(k) || '' },
  }
}

class El {
  constructor(tag, id = '') {
    this.tagName = String(tag).toUpperCase()
    this.id = id
    this.classList = new ClassList()
    this.style = makeStyle()
    this.children = []
    this.parentNode = null
    this.dataset = {}
    this.attrs = {}
    this._text = ''
    this._rect = { left: 10, top: 20, width: 100, height: 40 }
  }
  get className() { return this.classList.toString() }
  set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)) }
  get textContent() { return this._text || this.children.map(c => c.textContent).join('') }
  set textContent(v) { this._text = String(v ?? ''); this.children = [] }
  appendChild(c) {
    if (c.parentNode) c.remove()
    this.children.push(c)
    c.parentNode = this
    if (c.tagName === 'SCRIPT' && typeof c.onload === 'function') setImmediate(() => c.onload())
    return c
  }
  insertBefore(c, ref) {
    if (c.parentNode) c.remove()
    const idx = this.children.indexOf(ref)
    if (idx >= 0) this.children.splice(idx, 0, c)
    else this.children.push(c)
    c.parentNode = this
    return c
  }
  remove() {
    if (!this.parentNode) return
    this.parentNode.children = this.parentNode.children.filter(x => x !== this)
    this.parentNode = null
  }
  setAttribute(k, v) { this.attrs[k] = String(v) }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }
  getBoundingClientRect() { return this._rect }
  matches(sel) {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    if (sel === '[data-plugin-interactive]') return 'data-plugin-interactive' in this.attrs
    return false
  }
  closest(sel) {
    for (let e = this; e; e = e.parentNode) if (e.matches(sel)) return e
    return null
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  querySelectorAll(sel) {
    const out = []
    const walk = node => {
      for (const c of node.children) {
        if (c.matches(sel)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
}

function makePluginHostEnv() {
  const posted = []
  const head = new El('head')
  const body = new El('body')
  const html = new El('html')
  const foot = new El('div', 'foot')
  const caption = new El('div', 'caption')
  const quota = new El('div', 'quota')
  foot.appendChild(caption)
  foot.appendChild(quota)
  body.appendChild(foot)

  const doc = {
    head,
    body,
    documentElement: html,
    createElement: tag => new El(tag),
    getElementById: id => body.querySelector('#' + id),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
  }

  const ctx = {
    document: doc,
    console,
    chrome: { webview: { postMessage: m => posted.push(JSON.parse(JSON.stringify(m))) } },
  }
  vm.createContext(ctx)
  const globalWin = vm.runInContext('this', ctx)
  ctx.window = globalWin
  ctx.globalThis = globalWin
  ctx.getComputedStyle = function (el) {
    if (this !== globalWin) throw new TypeError('Illegal invocation')
    return el && el._cs ? el._cs : { display: 'block', visibility: 'visible', opacity: '1' }
  }
  vm.runInContext(PLUGIN_HOST_JS, ctx, { filename: 'plugin-host.js' })
  return { ctx, doc, body, head, html, foot, caption, quota, posted, host: ctx.CrossPetPluginHost }
}

async function runTests() {
  const cases = [
    ['plugin-host exposes required APIs and buffers events before register', async () => {
      const { host } = makePluginHostEnv()
      for (const key of ['register', 'dispatch', 'registerHitSelector', 'setOriginBadge', 'setDisplayMode', 'onSessionCardClick', 'manifest']) {
        assert.ok(key in host, 'missing API: ' + key)
      }
      host.dispatch('early', { ok: true })
      const received = []
      host.register('demo', { onEvent: (ev, payload) => received.push([ev, payload]) })
      host.dispatch('live', { n: 2 })
      assert.deepStrictEqual(received, [['early', { ok: true }], ['live', { n: 2 }]])
    }],

    ['setOriginBadge renders badge under #caption before #quota and toggles --host-color & ring', async () => {
      const { host, html, foot, caption, quota } = makePluginHostEnv()
      host.setOriginBadge({ id: 'devbox', name: 'devbox', color: '#d79921' })
      assert.strictEqual(html.style.getPropertyValue('--host-color'), '#d79921')
      assert.ok(html.classList.contains('has-host-color'))
      const badge = foot.children[1]
      assert.strictEqual(foot.children[0], caption)
      assert.strictEqual(badge.id, 'originBadge')
      assert.strictEqual(foot.children[2], quota)
      assert.ok(!badge.classList.contains('hidden'))
      assert.strictEqual(badge.textContent, '\u25cfdevbox')

      host.setHostRing(false)
      assert.ok(!html.classList.contains('has-host-color'))
      assert.strictEqual(html.style.getPropertyValue('--host-color'), '#d79921')

      host.setOriginBadge(null)
      assert.ok(badge.classList.contains('hidden'))
      assert.strictEqual(html.style.getPropertyValue('--host-color'), '')
    }],

    ['setDisplayMode toggles html.omni-compact and notifies plugins', async () => {
      const { host, html } = makePluginHostEnv()
      const seen = []
      host.register('demo', { onDisplayMode: m => seen.push(m) })
      host.setDisplayMode('compact')
      assert.ok(html.classList.contains('omni-compact'))
      assert.strictEqual(host.getDisplayMode(), 'compact')
      host.setDisplayMode('pet')
      assert.ok(!html.classList.contains('omni-compact'))
      assert.deepStrictEqual(seen, ['compact', 'pet'])
    }],

    ['registerHitSelector supports collectHitRects and isInteractiveTarget', async () => {
      const { host, body } = makePluginHostEnv()
      const card = new El('div')
      card.className = 'omni-card'
      card._rect = { left: 50, top: 80, width: 320, height: 90 }
      const btn = new El('button')
      card.appendChild(btn)
      body.appendChild(card)

      host.registerHitSelector('.omni-card')
      assert.ok(host.isInteractiveTarget(btn))
      const rects = []
      host.collectHitRects(rects)
      assert.strictEqual(JSON.stringify(rects), JSON.stringify([[48, 78, 324, 94]]))

      host.unregisterHitSelector('.omni-card')
      assert.ok(!host.isInteractiveTarget(btn))
    }],

    ['collectHitRects binds getComputedStyle receiver and handles hidden/text nodes', async () => {
      const { host, body } = makePluginHostEnv()
      const badge = new El('button', 'omni-inbox-badge')
      badge._rect = { left: 10, top: 30, width: 42, height: 22 }
      const hidden = new El('div', 'hidden-badge')
      hidden._rect = { left: 20, top: 20, width: 20, height: 20 }
      hidden._cs = { display: 'none', visibility: 'visible', opacity: '1' }
      body.appendChild(badge)
      body.appendChild(hidden)

      host.registerHitSelector('#omni-inbox-badge')
      host.registerHitSelector('#hidden-badge')
      const rects = []
      host.collectHitRects(rects)
      assert.strictEqual(JSON.stringify(rects), JSON.stringify([[8, 28, 46, 26]]))

      assert.ok(host.isInteractiveTarget({ nodeType: 3, parentElement: badge }))
    }],

    ['setCharacterLineProvider exposes character lines to plugins with safe default', async () => {
      const { host } = makePluginHostEnv()
      assert.strictEqual(JSON.stringify(host.getCharacterLines('happy')), JSON.stringify({ charId: '', lines: [] }))
      host.setCharacterLineProvider(pose => ({
        charId: 'claude',
        lines: pose === 'happy' ? ['完成！', ''] : ['等一下'],
      }))
      assert.strictEqual(JSON.stringify(host.getCharacterLines('happy')), JSON.stringify({ charId: 'claude', lines: ['完成！'] }))
      assert.strictEqual(JSON.stringify(host.getCharacterLines('asking')), JSON.stringify({ charId: 'claude', lines: ['等一下'] }))
    }],

    ['onSessionCardClick toggles class and dispatches metadata', async () => {
      const { host, html } = makePluginHostEnv()
      let clicked = null
      host.setOriginBadge({ id: 'srv1', name: 'Server 1', color: '#458588' })
      host.onSessionCardClick(info => { clicked = info })
      assert.ok(html.classList.contains('plugin-scard-clickable'))
      assert.ok(host.hasSessionCardClick())
      const handled = host.handleSessionCardClick('sess-42', { pose: 'writing' }, { charId: 'claude', role: 'main' })
      assert.strictEqual(handled, true)
      assert.strictEqual(clicked.sessionId, 'sess-42')
      assert.strictEqual(clicked.characterId, 'claude')
      assert.strictEqual(clicked.origin.id, 'srv1')
    }],

    ['boot loads CSS and JS assets from crosspet.plugin and posts pluginReady', async () => {
      const { host, head, body, posted } = makePluginHostEnv()
      await host.boot({
        windowId: 'main',
        page: 'index',
        plugins: [{
          id: 'omni-pet',
          dir: 'omni-pet',
          web: {
            index: {
              css: ['https://crosspet.plugin/omni-pet/web/omni-overlay.css'],
              js: ['https://crosspet.plugin/omni-pet/web/omni-overlay.js'],
            },
            settings: { css: [], js: ['https://crosspet.plugin/omni-pet/web/omni-settings.js'] },
          },
        }],
      })
      assert.strictEqual(head.children.length, 1)
      assert.strictEqual(head.children[0].href, 'https://crosspet.plugin/omni-pet/web/omni-overlay.css')
      const scripts = body.children.filter(c => c.tagName === 'SCRIPT')
      assert.strictEqual(scripts.length, 1)
      assert.strictEqual(scripts[0].src, 'https://crosspet.plugin/omni-pet/web/omni-overlay.js')
      assert.deepStrictEqual(posted.at(-1), { pluginReady: true, windowId: 'main' })
    }],

    ['index.html includes plugin-host.js before final inline script and hooks hitRects', async () => {
      const tagPos = INDEX_HTML.indexOf('<script src="plugin-host.js"></script>')
      const inlinePos = INDEX_HTML.lastIndexOf('<script>\n')
      assert.ok(tagPos > 0 && tagPos < inlinePos, 'plugin-host.js must be loaded before final inline script')
      assert.ok(INDEX_HTML.includes('html.omni-compact #fit'), 'index.html missing omni-compact CSS')
      assert.ok(INDEX_HTML.includes('html.has-host-color #shadow'), 'index.html missing host-color shadow ring CSS')
      assert.ok(!INDEX_HTML.includes('html.no-name #originBadge'), 'index.html should keep #originBadge independent of showName')
      assert.ok(INDEX_HTML.includes('html.tucked #originBadge'), 'index.html missing tucked hide rule for originBadge')
    }],

    ['settings.html hides native ai tab and exposes plugin tab according to pluginCaps', async () => {
      assert.ok(SETTINGS_HTML.includes('<script src="plugin-host.js"></script>'))
      assert.ok(SETTINGS_HTML.includes('data-tab="plugin"'))

      // Run real settings.html via minimal DOM
      const { makePage } = (() => {
        const src = fs.readFileSync(path.join(__dirname, 'settings_multi_pets_test.cjs'), 'utf8')
        const cut = src.indexOf('const cases = [')
        const mod = {}
        vm.runInNewContext(src.slice(0, cut) + '\n__export.makePage = makePage; __export.BASE = BASE;', {
          require, __dirname, console, process, __export: mod,
        })
        return mod
      })()

      const p = makePage()
      let mounted = false, lastState = null
      p.document.body // ensure initialized
      // Without pluginCaps: ai tab visible, plugin tab hidden
      p.push({})
      assert.ok(!p.q('#tabs [data-tab="ai"]').classList.contains('hidden'))
      assert.ok(p.$('pluginTabBtn').classList.contains('hidden'))

      // With DisableNativeIntegrations + HasSettingsTab: ai tab hidden, plugin tab shown with title
      p.push({
        pluginCaps: {
          disableNativeIntegrations: true,
          disableUpstreamUpdate: true,
          hasSettingsTab: true,
          settingsTabTitle: 'Omni',
        },
      })
      assert.ok(p.q('#tabs [data-tab="ai"]').classList.contains('hidden'))
      assert.ok(p.$('integrateCard').classList.contains('hidden'))
      assert.ok(!p.$('pluginTabBtn').classList.contains('hidden'))
      assert.strictEqual(p.$('pluginTabBtn').textContent, 'Omni')
      assert.ok(!p.$('pluginSettingsCard').classList.contains('hidden'))

      // With disableLocalQuota: local quota rows hidden, style controls remain visible
      const gptRow = p.q('input[data-key="gptQuota"]')?.closest('.item')
      const agyRow = p.q('input[data-key="agyQuota"]')?.closest('.item')
      const dsRow = p.q('input[data-key="dsQuota"]')?.closest('.item')
      const aggRow = p.q('input[data-key="quotaAggregate"]')?.closest('.item')
      p.push({
        agyQuota: true,
        pluginCaps: {
          disableLocalQuota: true,
          disableNativeIntegrations: true,
          hasSettingsTab: true,
          settingsTabTitle: 'Omni',
        },
      })
      assert.ok(gptRow.classList.contains('hidden'))
      assert.ok(agyRow.classList.contains('hidden'))
      assert.ok(dsRow.classList.contains('hidden'))
      assert.ok(p.$('agyQuotaModeRow').classList.contains('hidden'))
      assert.ok(!aggRow.classList.contains('hidden'))
    }],

    ['dockCut returns steady-state cut ignoring stage transform and unloaded edge art', async () => {
      const m = INDEX_HTML.match(/function dockCut\(side\) \{[\s\S]*?\n\}/)
      assert.ok(m, 'dockCut function not found in index.html')
      let rect = { left: 134, top: 60, width: 82, height: 181 }
      let poses = { edge_left: ['edge_left.webp'], edge_right: ['edge_right.webp'] }
      let canvasW = 410
      let fitWidth = 410
      let stageTransform = 'matrix(1, 0, 0, 1, 134, 0)'
      const ctx = {
        get canvasW() { return canvasW },
        innerWidth: 260,
        $: id => (id === 'fit' ? { clientWidth: fitWidth } : { id }),
        char: () => ({ poses }),
        shownRect: () => rect,
        getComputedStyle: () => ({ transform: stageTransform }),
        DOMMatrix: class {
          constructor(v) {
            const parts = typeof v === 'string' && v.startsWith('matrix(')
              ? v.slice(7, -1).split(',').map(Number)
              : null
            this.m41 = parts && parts.length === 6 ? parts[4] : 0
          }
        },
      }
      vm.createContext(ctx)
      vm.runInContext(m[0], ctx)

      // Edge art present: immune to in-flight slideFrom translateX and unloaded image
      assert.strictEqual(ctx.dockCut('left'), 0)
      rect = null
      assert.strictEqual(ctx.dockCut('left'), 0)
      stageTransform = 'matrix(1, 0, 0, 1, -134, 0)'
      assert.strictEqual(ctx.dockCut('right'), 410)
      canvasW = 0
      fitWidth = 260
      assert.strictEqual(ctx.dockCut('right'), 260)

      // Fallback sprite (no edge_left): subtracts active stage translateX
      poses = { idle: ['idle.webp'] }
      canvasW = 410
      rect = { left: 134, top: 60, width: 156, height: 181 }
      stageTransform = 'matrix(1, 0, 0, 1, 7, 0)'
      assert.strictEqual(ctx.dockCut('left'), 205)
      stageTransform = 'none'
      rect = { left: 127, top: 60, width: 156, height: 181 }
      assert.strictEqual(ctx.dockCut('left'), 205)
      rect = null
      assert.strictEqual(ctx.dockCut('left'), null)
    }],
  ]

  let failed = 0
  for (const [name, fn] of cases) {
    try {
      await fn()
      console.log('ok  ', name)
    } catch (e) {
      failed++
      console.log('FAIL', name, '—', e && e.stack || e)
    }
  }
  console.log(`${cases.length - failed}/${cases.length} passed`)
  process.exit(failed ? 1 : 0)
}

runTests()
