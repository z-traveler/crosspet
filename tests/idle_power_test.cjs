// Regression tests for idle/tucked animation pausing, SVG FX throttling/scoping,
// mini-helper resting pause, and bob-stable hitRects in app/web/index.html + mini-helper.js.
// Run: node tests/idle_power_test.cjs
'use strict'
const fs = require('fs'), path = require('path'), vm = require('vm')
const assert = require('assert')
const { makeClock, START, WEB } = require('./page_harness.cjs')

const INDEX_HTML = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8').replace(/\r\n/g, '\n')

function makeIdlePage(startMs = START) {
  const clk = makeClock(startMs)
  let rafCalls = 0
  const observed = []
  const observerCbs = []

  class ClassList {
    constructor() { this.set = new Set() }
    add(...a) { a.forEach(x => this.set.add(x)) }
    remove(...a) { a.forEach(x => this.set.delete(x)) }
    contains(x) { return this.set.has(x) }
    toggle(x, force) { const on = force === undefined ? !this.set.has(x) : !!force; if (on) this.set.add(x); else this.set.delete(x); return on }
    toString() { return [...this.set].join(' ') }
  }

  class FakeSvg {
    constructor() {
      this._paused = false
      this._t = 0
      this.pauseCalls = 0
      this.setTimeCalls = 0
    }
    pauseAnimations() { this._paused = true; this.pauseCalls++ }
    animationsPaused() { return this._paused }
    getCurrentTime() { return this._t }
    setCurrentTime(t) { this._t = t; this.setTimeCalls++ }
    setAttribute() {}
    getBBox() { return { x: 0, y: 0, width: 10, height: 10 } }
    querySelectorAll() { return [] }
  }

  class El {
    constructor(tag, id = '') {
      this.tagName = String(tag).toUpperCase()
      this.id = id
      this.classList = new ClassList()
      this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return '' } }
      this.children = []
      this.parentNode = null
      this._text = ''
      this._html = ''
      this._src = ''
      this.attrs = {}
      this.complete = true
      this.naturalWidth = 100
      this.naturalHeight = 100
      this.onload = null
      this.dataset = {}
      this.listeners = {}
      this._rect = { left: 0, top: 0, width: 100, height: 100 }
      this._svgs = []
      this.offsetParent = null
      this.offsetLeft = 0
      this.offsetTop = 0
      this._offsetWidth = 0
      this._offsetHeight = 0
    }
    get className() { return this.classList.toString() }
    set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)) }
    get textContent() { return this._text }
    set textContent(v) { this._text = String(v ?? '') }
    get innerHTML() { return this._html }
    set innerHTML(v) {
      this._html = String(v)
      if (this.id === 'fx') {
        this._svgs = this._html.includes('<svg') ? [new FakeSvg()] : []
      }
    }
    get src() { return this._src }
    set src(v) {
      this._src = String(v); this.attrs.src = this._src
      if (this.tagName === 'IMG') { const el = this; clk.setTimeout(() => { if (el.onload) el.onload() }, 5) }
    }
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null }
    setAttribute(n, v) { this.attrs[n] = String(v) }
    removeAttribute(n) { delete this.attrs[n]; if (n === 'src') this._src = '' }
    appendChild(c) { if (c.parentNode) c.remove(); this.children.push(c); c.parentNode = this; return c }
    replaceChildren(...c) { this.children = []; c.forEach(x => this.appendChild(x)) }
    append(...c) { c.forEach(x => this.appendChild(x)) }
    remove() { if (this.parentNode) { const p = this.parentNode; p.children = p.children.filter(x => x !== this); this.parentNode = null } }
    querySelector(sel) {
      if (sel !== 'svg') return null
      if (!this._svg) this._svg = new FakeSvg()
      return this._svg
    }
    querySelectorAll() { return [] }
    getBoundingClientRect() { return { ...this._rect, right: this._rect.left + this._rect.width, bottom: this._rect.top + this._rect.height } }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn) }
    dispatch(type) { for (const fn of this.listeners[type] || []) fn({ target: this }) }
    get offsetWidth() { return this._offsetWidth }
    get offsetHeight() { return this._offsetHeight }
    closest() { return null }
  }

  const els = {}
  for (const id of ['fit', 'wrap', 'bubble', 'stage', 'aura', 'shadow', 'figure', 'body', 'a', 'b', 'blink', 'fx', 'cards', 'more', 'newsCard', 'newsText', 'poof', 'foot', 'caption', 'quota'])
    els[id] = new El(['a', 'b', 'blink'].includes(id) ? 'img' : 'div', id)
  els.a.classList.add('on'); els.bubble.classList.add('hide'); els.newsCard.classList.add('hidden')
  els.cards.appendChild(els.more)

  // Realistic figure/body geometry matching index.html CSS (#stage 250x241, #body 17.8%/21.1% 64.5%x75%)
  els.figure._rect = { left: 5, top: 60, width: 250, height: 241 }
  els.figure._offsetWidth = 250
  els.figure._offsetHeight = 241
  els.body.offsetParent = els.figure
  els.body.offsetLeft = 45
  els.body.offsetTop = 51
  els.body._offsetWidth = 161
  els.body._offsetHeight = 181
  els.body._rect = { left: 50, top: 111, width: 161, height: 181 }

  const store = new Map()
  const document = {
    getElementById: id => els[id] || null,
    documentElement: new El('html'),
    body: new El('body'),
    head: new El('head'),
    createElement: tag => new El(tag),
    querySelectorAll: sel => {
      if (sel === '#fx svg, #cards svg') {
        const cardSvgs = els.cards.children.filter(c => c !== els.more && c._svg).map(c => c._svg)
        return [...els.fx._svgs, ...cardSvgs]
      }
      return []
    },
    elementFromPoint: () => null,
  }

  class FakeDate extends Date {
    constructor(...a) { super(...(a.length ? a : [clk.now()])) }
    static now() { return clk.now() }
  }

  const shellMsgs = []
  const ctx = {
    Date: FakeDate, console, innerWidth: 260, innerHeight: 362,
    setTimeout: clk.setTimeout, clearTimeout: clk.clear,
    setInterval: clk.setInterval, clearInterval: clk.clear,
    requestAnimationFrame: cb => { rafCalls++; return clk.setTimeout(() => cb(clk.now()), 6) },
    cancelAnimationFrame: id => clk.clear(id),
    performance: { now: () => clk.now() },
    document,
    Image: class { set src(v) {} },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; observerCbs.push(cb) }
      observe(target, opts) { observed.push({ id: target && target.id, opts }) }
    },
    getComputedStyle: () => ({ objectPosition: '50% 100%', display: 'block', visibility: 'visible', getPropertyValue: () => '' }),
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    fetch: () => new Promise(() => {}),
    AbortController: class { constructor() { this.signal = {} } abort() {} },
    addEventListener() {},
    webkit: { messageHandlers: { pet: { postMessage: m => shellMsgs.push(JSON.parse(JSON.stringify(m))) } } },
  }
  ctx.window = ctx
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext('Math.random = () => 0.99', ctx)
  for (const f of ['effects.js', 'text-size.js', 'codex-quota.js', 'quota-aggregate.js', 'agy-quota.js', 'quota-bars.js', 'plugin-update.js', 'stand-in.js', 'follow-policy.js', 'codex-resets.js', 'break-reminders.js', 'peak-hours.js', 'whats-new.js', 'companions.js', 'friendship.js', 'pair-chat.js', 'pet-talk.js', 'notebook-diary.js', 'notebook.js', 'notebook-lines.js', 'notebook-friends.js', 'notebook-events.js', 'notebook-backfill.js', 'mini-helper.js'])
    vm.runInContext(fs.readFileSync(path.join(WEB, f), 'utf8'), ctx, { filename: f })
  const start = INDEX_HTML.lastIndexOf('<script>\n'), end = INDEX_HTML.lastIndexOf('</script>')
  vm.runInContext(INDEX_HTML.slice(start + '<script>'.length, end), ctx, { filename: 'index.html' })
  const run = code => vm.runInContext(code, ctx)

  const POSES = ['idle', 'thinking', 'listening', 'reading', 'writing', 'happy', 'oops', 'surprised', 'pat', 'sleeping', 'tired', 'edge_left', 'edge_left_peek', 'mini']
  const frames = id => Object.fromEntries(POSES.map(p => [p, [p === 'mini' ? `/characters/${id}/mini.webp` : `/characters/${id}/${p}.webp`]]))
  const manifest = { characters: {
    claude: { name: 'Claude', greeting: 'hi', lines: {}, poses: frames('claude') },
    gemini: { name: 'Gemini', greeting: 'hi', lines: {}, poses: frames('gemini') },
  } }

  return {
    els, clk, run, observed, shellMsgs, manifest,
    advance: ms => clk.advance(ms),
    getRafCalls: () => rafCalls,
    resetRafCalls: () => { rafCalls = 0 },
    triggerMutation: () => observerCbs.forEach(cb => cb([])),
    minis: () => run(`$('figure').children.filter(c => c.classList.contains('mini')).map(c => c.className)`),
  }
}

async function boot(e) {
  e.run(`localStorage.setItem('crosspet-friendship', JSON.stringify({ 'claude+gemini': { points: 200, shown: 2 } }))`)
  e.run(`init(${JSON.stringify(e.manifest)})`)
  await e.advance(1000)
  e.run(`setCharacter('claude', true)`)
  await e.advance(1000)
}

const cases = [
  ['css pauses continuous animations on resting and tucked (keeping peek #body active)', async () => {
    assert.ok(INDEX_HTML.includes('html.resting #body'), 'missing html.resting #body rule')
    assert.ok(INDEX_HTML.includes('html.resting #aura'), 'missing html.resting #aura rule')
    assert.ok(INDEX_HTML.includes('html.resting .mini'), 'missing html.resting .mini rule')
    assert.ok(INDEX_HTML.includes('html.tucked:not(.tucked-peek) #body'), 'missing tucked non-peek #body rule')
    assert.ok(INDEX_HTML.includes('html.tucked #aura'), 'missing tucked #aura rule')
    assert.ok(INDEX_HTML.includes('html.tucked #fx'), 'missing tucked #fx rule')
    assert.ok(INDEX_HTML.includes('html.tucked #cards'), 'missing tucked #cards rule')
    assert.ok(INDEX_HTML.includes('html.tucked .mini'), 'missing tucked .mini rule')
  }],

  ['fxObserver observes only #fx and #cards, never #stage', async () => {
    const e = makeIdlePage()
    const ids = e.observed.map(o => o.id).sort()
    assert.deepStrictEqual(ids, ['cards', 'fx'], 'unexpected MutationObserver targets: ' + JSON.stringify(e.observed))
  }],

  ['idle resting pauses CSS, SVG FX, and mini-helper timers after 30s and resumes on hover/pat/work', async () => {
    const e = makeIdlePage()
    await boot(e)
    assert.strictEqual(e.run('fxFps'), 30, 'default active fxFps should be 30')
    e.run('setPowerSave(true)')
    assert.strictEqual(e.run('fxFps'), 20, 'powerSave active fxFps should be 20')
    e.run('setPowerSave(false)')
    assert.strictEqual(e.run('fxFps'), 30, 'non-powerSave active fxFps should return to 30')
    assert.strictEqual(e.run(`document.documentElement.classList.contains('resting')`), false)

    // Advance past 30s idle rest threshold
    await e.advance(31000)
    assert.strictEqual(e.run('fxResting'), true, 'should enter fxResting after 30s idle')
    assert.strictEqual(e.run(`document.documentElement.classList.contains('resting')`), true, 'html.resting should be set')
    assert.strictEqual(e.run(`$('fx').classList.contains('rest')`), true, '#fx.rest should be set')
    assert.strictEqual(e.run('fxFps'), 0, 'fxFps should drop to 0 while resting in idle')

    // While resting: zero rAF calls, zero SVG ticks, zero mini laps
    e.resetRafCalls()
    const svg = e.els.fx._svgs[0]
    const beforeTicks = svg.setTimeCalls
    e.run('Math.random = () => 0')
    let sawLapWhileResting = false
    for (let t = 0; t < 40000; t += 500) {
      await e.advance(500)
      if (e.minis().some(cls => cls.split(' ').includes('lap'))) sawLapWhileResting = true
    }
    assert.strictEqual(e.getRafCalls(), 0, 'no rAF should run while resting in idle')
    assert.strictEqual(svg.setTimeCalls, beforeTicks, 'no SVG ticks while resting in idle')
    assert.strictEqual(sawLapWhileResting, false, 'mini helpers should not start idle laps while resting')

    // Hover (#body mouseenter) resumes smoothly and immediately
    e.els.body.dispatch('mouseenter')
    assert.strictEqual(e.run('fxResting'), false, 'mouseenter should wake from rest')
    assert.strictEqual(e.run(`document.documentElement.classList.contains('resting')`), false, 'html.resting should clear on mouseenter')
    assert.strictEqual(e.run('fxFps'), 30, 'fxFps should resume to 30 on mouseenter')
    let sawLapAfterWake = false
    for (let t = 0; t < 15000; t += 500) {
      await e.advance(500)
      if (e.minis().some(cls => cls.split(' ').includes('lap'))) sawLapAfterWake = true
    }
    assert.strictEqual(sawLapAfterWake, true, 'mini helpers should resume idle laps after waking')

    // Settle into rest again, then wake via work pose
    e.run('Math.random = () => 0.99')
    await e.advance(35000)
    assert.strictEqual(e.run(`document.documentElement.classList.contains('resting')`), true)
    e.run(`applyCharState('claude', { pose: 'writing', event: 'PreToolUse', ts: Date.now() / 1000 })`)
    await e.advance(300)
    assert.strictEqual(e.run('fxResting'), false)
    assert.strictEqual(e.run(`document.documentElement.classList.contains('resting')`), false)
    assert.strictEqual(e.run('fxFps'), 30)
    assert.ok(e.minis().every(cls => cls.split(' ').includes('lap')), 'working pose should keep mini busy laps active')
  }],

  ['sleeping keeps zZz visible at 5fps using setInterval with zero rAF spinning', async () => {
    const e = makeIdlePage()
    await boot(e)
    e.run(`setPose('sleeping', true)`)
    await e.advance(31000)
    assert.strictEqual(e.run('fxResting'), true)
    assert.strictEqual(e.run(`$('fx').classList.contains('rest')`), false, 'sleeping zZz must stay visible')
    assert.strictEqual(e.run(`document.documentElement.classList.contains('resting')`), true, 'sleeping rest pauses CSS bob/aura')
    assert.strictEqual(e.run('fxFps'), 5, 'sleeping fxFps should be 5')

    e.resetRafCalls()
    const svg = e.els.fx._svgs[0]
    assert.ok(svg, 'sleeping pose should render zZz SVG')
    const startTicks = svg.setTimeCalls
    await e.advance(2000)
    const ticks = svg.setTimeCalls - startTicks
    assert.strictEqual(e.getRafCalls(), 0, '5fps sleeping loop must NOT spin requestAnimationFrame')
    assert.ok(ticks >= 9 && ticks <= 11, `expected ~10 ticks in 2s at 5fps, got ${ticks}`)
  }],

  ['tucked stops FX and minis cleanly; peek toggles tucked-peek; untuck resumes', async () => {
    const e = makeIdlePage()
    await boot(e)
    e.run(`setTucked('left', false)`)
    await e.advance(300)
    assert.strictEqual(e.run(`document.documentElement.classList.contains('tucked')`), true)
    assert.strictEqual(e.run(`document.documentElement.classList.contains('tucked-peek')`), false)
    assert.strictEqual(e.run('fxFps'), 0, 'fxFps must be 0 when tucked')
    assert.ok(e.minis().every(cls => cls.split(' ').includes('off')), 'minis must be off when tucked')

    e.resetRafCalls()
    e.run('Math.random = () => 0')
    await e.advance(25000)
    assert.strictEqual(e.getRafCalls(), 0, 'no rAF while tucked')
    assert.ok(e.minis().every(cls => !cls.split(' ').includes('lap')), 'no mini laps while tucked')

    e.run(`setTucked('left', true)`)
    assert.strictEqual(e.run(`document.documentElement.classList.contains('tucked-peek')`), true)
    assert.strictEqual(e.run('fxFps'), 0, 'fxFps stays 0 while tucked-peek')

    e.run('Math.random = () => 0.99')
    e.run(`setTucked(null)`)
    await e.advance(300)
    assert.strictEqual(e.run(`document.documentElement.classList.contains('tucked')`), false)
    assert.strictEqual(e.run('fxFps'), 30, 'fxFps should resume after untuck')
    assert.ok(e.minis().every(cls => !cls.split(' ').includes('off')), 'minis should resume after untuck')
  }],

  ['fxLoop stops completely when zero SVGs exist and restarts when an SVG appears', async () => {
    const e = makeIdlePage()
    await boot(e)
    e.run(`setFx('idle', true, 'none')`)
    assert.strictEqual(e.els.fx._svgs.length, 0)
    assert.strictEqual(e.run('fxFps'), 0, 'fxFps should drop to 0 with zero SVGs')
    e.resetRafCalls()
    await e.advance(2000)
    assert.strictEqual(e.getRafCalls(), 0, 'no rAF when zero SVGs exist')

    e.run(`setFx('idle', true)`)
    assert.strictEqual(e.els.fx._svgs.length, 1)
    assert.strictEqual(e.els.fx._svgs[0]._paused, true, 'newly inserted SVG must immediately pause native SMIL')
    assert.strictEqual(e.run('fxFps'), 30, 'fxFps should restart when SVG is added')
  }],

  ['hitRects stays identical across #body bob frames and pushes updateHitRects on UI change', async () => {
    const e = makeIdlePage()
    await boot(e)
    e.els.body._rect = { left: 50, top: 111, width: 161, height: 181 }
    const r0 = e.run('hitRects()')
    // Simulate m-bob moving #body upward by 4.5px via transform
    e.els.body._rect = { left: 50, top: 106.5, width: 161, height: 181 }
    const r1 = e.run('hitRects()')
    e.els.body._rect = { left: 48, top: 102, width: 165, height: 181 }
    const r2 = e.run('hitRects()')
    assert.strictEqual(r1, r0, 'hitRects changed during #body bob transform')
    assert.strictEqual(r2, r0, 'hitRects changed during #body rock/hop transform')
    const parsed = JSON.parse(r0)
    // Layout box is left=5+45=50, top=60+51=111, w=161, h=181; padded: [44, 101, 173, 195]
    assert.deepStrictEqual(parsed[0], [44, 101, 173, 195], 'unexpected stabilized #body hit rect: ' + r0)

    // Pointer bridge pushes updateHitRects when bubble changes
    e.run('setPointerBridge(true)')
    const before = e.shellMsgs.filter(m => m.updateHitRects).length
    e.run(`say('hello world')`)
    await e.advance(100)
    const after = e.shellMsgs.filter(m => m.updateHitRects).length
    assert.ok(after > before, 'say() should push updateHitRects when pointerBridge is enabled')
  }],
]

;(async () => {
  let failed = 0
  for (const [name, fn] of cases) {
    try {
      await fn()
      console.log('ok  ', name)
    } catch (err) {
      failed++
      console.log('FAIL', name, '—', err && err.stack || err)
    }
  }
  console.log(`${cases.length - failed}/${cases.length} passed`)
  process.exit(failed ? 1 : 0)
})()
