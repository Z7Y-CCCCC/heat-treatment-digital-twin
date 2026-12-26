import test from 'node:test'
import assert from 'node:assert/strict'
import { vSlidingPill } from '../src/directives/slidingPill.js'

function createFakeButton(label, rect, { pressed = false, active = false, radius = '20px', bg = 'rgb(255, 255, 255)', shadow = '0 2px 7px rgba(0,0,0,0.1)' } = {}) {
  const attrs = new Map()
  if (pressed) attrs.set('aria-pressed', 'true')
  const classes = new Set(active ? ['active'] : [])
  return {
    tagName: 'BUTTON',
    label,
    rect,
    computed: { borderRadius: radius, backgroundColor: bg, boxShadow: shadow },
    getBoundingClientRect() { return this.rect },
    getAttribute(name) { return attrs.get(name) ?? null },
    setAttribute(name, val) { attrs.set(name, String(val)) },
    removeAttribute(name) { attrs.delete(name) },
    classList: {
      contains: c => classes.has(c),
      add: c => classes.add(c),
      remove: c => classes.delete(c)
    }
  }
}

function createFakeHost(rect, buttons) {
  const classes = new Set()
  const children = [...buttons]
  const props = new Map()
  const host = {
    tagName: 'NAV',
    rect,
    clientLeft: 1,
    clientTop: 1,
    scrollLeft: 0,
    scrollTop: 0,
    children,
    get firstChild() { return children[0] || null },
    style: {
      position: '',
      setProperty: (k, v) => props.set(k, v),
      getPropertyValue: k => props.get(k) || ''
    },
    classList: {
      contains: c => classes.has(c),
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c))
    },
    insertBefore(node, ref) {
      const idx = ref ? children.indexOf(ref) : children.length
      children.splice(idx < 0 ? 0 : idx, 0, node)
      node.remove = () => {
        const pos = children.indexOf(node)
        if (pos >= 0) children.splice(pos, 1)
      }
      return node
    },
    getBoundingClientRect() { return this.rect },
    querySelector() {
      return children.find(c => c.tagName === 'BUTTON' && (c.getAttribute('aria-pressed') === 'true' || c.classList.contains('active'))) || null
    }
  }
  return host
}

test('vSlidingPill snaps on initial paint, glides on subsequent tab switches, preserves sticky position, and cleans up on unmount', () => {
  const rafQueue = []
  let rafId = 0
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame

  globalThis.requestAnimationFrame = fn => { const id = ++rafId; rafQueue.push({ id, fn }); return id }
  globalThis.cancelAnimationFrame = id => { const i = rafQueue.findIndex(item => item.id === id); if (i >= 0) rafQueue.splice(i, 1) }
  globalThis.document = {
    createElement(tag) {
      const attrs = new Map()
      return {
        tagName: tag.toUpperCase(),
        className: '',
        style: {},
        setAttribute: (k, v) => attrs.set(k, v),
        getAttribute: k => attrs.get(k),
        remove() {}
      }
    }
  }
  globalThis.window = {
    getComputedStyle(target) {
      if (target.computed) return target.computed
      return {
        position: target.forcedPosition || 'static',
        getPropertyValue: k => target.style.getPropertyValue(k)
      }
    }
  }

  try {
    const b1 = createFakeButton('外部接口', { left: 15, top: 15, width: 80, height: 32 }, { pressed: true })
    const b2 = createFakeButton('现场采集', { left: 95, top: 15, width: 84, height: 32 })
    const b3 = createFakeButton('模拟演示', { left: 179, top: 15, width: 80, height: 32 })
    const host = createFakeHost({ left: 10, top: 10, width: 254, height: 42 }, [b1, b2, b3])

    // 1) Initial mount snaps cleanly without transition
    vSlidingPill.mounted(host, {})
    assert.equal(host.style.position, 'relative')
    assert.equal(host.classList.contains('sliding-pill-host'), true)
    const thumb = host.firstChild
    assert.equal(thumb.className, 'sliding-pill-thumb')
    assert.equal(thumb.style.transform, 'translate3d(4px, 4px, 0)')
    assert.equal(thumb.style.width, '80px')
    assert.equal(thumb.style.height, '32px')
    assert.equal(thumb.style.opacity, '1')
    assert.equal(thumb.style.borderRadius, '20px')
    assert.equal(host.classList.contains('sliding-pill-ready'), false, 'initial paint snaps before enabling transition')

    // Flush rAF to mark ready
    while (rafQueue.length) rafQueue.shift().fn()
    assert.equal(host.classList.contains('sliding-pill-ready'), true)
    assert.equal(thumb.style.transition, '')

    // 2) Switching active tab smoothly glides to b2 with ready class preserved
    b1.removeAttribute('aria-pressed')
    b2.setAttribute('aria-pressed', 'true')
    vSlidingPill.updated(host, {})
    while (rafQueue.length) rafQueue.shift().fn()
    assert.equal(host.classList.contains('sliding-pill-ready'), true)
    assert.equal(thumb.style.transform, 'translate3d(84px, 4px, 0)')
    assert.equal(thumb.style.width, '84px')

    // 3) Preserves sticky positioning on sticky tab bars
    const stickyHost = createFakeHost({ left: 0, top: 0, width: 200, height: 40 }, [b2])
    stickyHost.forcedPosition = 'sticky'
    vSlidingPill.mounted(stickyHost, {})
    assert.equal(stickyHost.style.position, '', 'sticky host must not be forced to position: relative')

    // 4) Unmount removes thumb and classes cleanly
    vSlidingPill.unmounted(host)
    assert.equal(host.classList.contains('sliding-pill-host'), false)
    assert.equal(host.children.includes(thumb), false)
    vSlidingPill.unmounted(stickyHost)

    // 5) Headless/non-DOM renderer nodes safely no-op
    assert.doesNotThrow(() => {
      vSlidingPill.mounted({}, {})
      vSlidingPill.updated({}, {})
      vSlidingPill.unmounted({})
    })
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
  }
})
