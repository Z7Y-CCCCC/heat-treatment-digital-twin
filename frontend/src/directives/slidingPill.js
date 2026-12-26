const ACTIVE_SELECTOR = [
  ':scope > button[aria-pressed="true"]',
  ':scope > button[aria-selected="true"]',
  ':scope > button[aria-checked="true"]',
  ':scope > button[aria-current="page"]',
  ':scope > button.active',
  ':scope > button.is-active',
  ':scope > a[aria-current="page"]',
  ':scope > a.active',
  ':scope > a.is-active'
].join(', ')

const STATE_KEY = '__slidingPillState'

function isRealDomElement(el) {
  return Boolean(
    el
    && typeof window !== 'undefined'
    && typeof document !== 'undefined'
    && typeof el.getBoundingClientRect === 'function'
    && typeof el.querySelector === 'function'
    && typeof el.insertBefore === 'function'
  )
}

function findActiveItem(el) {
  try {
    return el.querySelector(ACTIVE_SELECTOR)
  } catch {
    for (const child of el.children || []) {
      const tag = String(child.tagName || '').toUpperCase()
      if (tag !== 'BUTTON' && tag !== 'A') continue
      if (
        child.getAttribute?.('aria-pressed') === 'true'
        || child.getAttribute?.('aria-selected') === 'true'
        || child.getAttribute?.('aria-checked') === 'true'
        || child.getAttribute?.('aria-current') === 'page'
        || child.classList?.contains('active')
        || child.classList?.contains('is-active')
      ) {
        return child
      }
    }
    return null
  }
}

function applyThumbStyleFromOptions(el, bindingValue) {
  if (!bindingValue || typeof bindingValue !== 'object') return
  if (bindingValue.bg) el.style.setProperty('--sliding-pill-bg', String(bindingValue.bg))
  if (bindingValue.shadow) el.style.setProperty('--sliding-pill-shadow', String(bindingValue.shadow))
  if (bindingValue.radius) el.style.setProperty('--sliding-pill-radius', String(bindingValue.radius))
  if (bindingValue.border) el.style.setProperty('--sliding-pill-border', String(bindingValue.border))
}

function syncThumb(el, { immediate = false } = {}) {
  const state = el[STATE_KEY]
  if (!state) return
  const { thumb } = state
  const active = findActiveItem(el)
  if (!active) {
    thumb.style.opacity = '0'
    state.positioned = false
    el.classList.remove('sliding-pill-ready')
    return
  }

  const hostRect = el.getBoundingClientRect()
  const activeRect = active.getBoundingClientRect()
  if (hostRect.width <= 0 || hostRect.height <= 0 || activeRect.width <= 0 || activeRect.height <= 0) {
    thumb.style.opacity = '0'
    state.positioned = false
    el.classList.remove('sliding-pill-ready')
    return
  }

  // Mirror the active button's own border-radius/background/shadow when no explicit CSS variable override was set.
  if (typeof window.getComputedStyle === 'function') {
    const hostStyle = window.getComputedStyle(el)
    const activeStyle = window.getComputedStyle(active)
    const hasCustomRadius = Boolean(hostStyle?.getPropertyValue('--sliding-pill-radius')?.trim())
    const hasCustomBg = Boolean(hostStyle?.getPropertyValue('--sliding-pill-bg')?.trim())
    const hasCustomShadow = Boolean(hostStyle?.getPropertyValue('--sliding-pill-shadow')?.trim())
    if (!hasCustomRadius && activeStyle?.borderRadius && activeStyle.borderRadius !== '0px') {
      thumb.style.borderRadius = activeStyle.borderRadius
    }
    if (!state.capturedStyle && !el.classList.contains('sliding-pill-ready')) {
      if (!hasCustomBg && activeStyle?.backgroundColor && activeStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' && activeStyle.backgroundColor !== 'transparent') {
        thumb.style.backgroundColor = activeStyle.backgroundColor
      }
      if (!hasCustomShadow && activeStyle?.boxShadow && activeStyle.boxShadow !== 'none') {
        thumb.style.boxShadow = activeStyle.boxShadow
      }
      state.capturedStyle = true
    }
  }

  const x = activeRect.left - hostRect.left - (el.clientLeft || 0) + (el.scrollLeft || 0)
  const y = activeRect.top - hostRect.top - (el.clientTop || 0) + (el.scrollTop || 0)
  const shouldSnap = immediate || !state.positioned

  if (shouldSnap) {
    el.classList.remove('sliding-pill-ready')
    thumb.style.transition = 'none'
  }

  thumb.style.width = `${activeRect.width}px`
  thumb.style.height = `${activeRect.height}px`
  thumb.style.transform = `translate3d(${x}px, ${y}px, 0)`
  thumb.style.opacity = '1'
  state.positioned = true

  if (shouldSnap) {
    // Commit snapped geometry on current frame, then re-enable smooth gliding on next frame.
    if (state.enableRaf) cancelAnimationFrame(state.enableRaf)
    state.enableRaf = requestAnimationFrame(() => {
      state.enableRaf = 0
      if (!el[STATE_KEY]) return
      thumb.style.transition = ''
      el.classList.add('sliding-pill-ready')
    })
  } else if (!el.classList.contains('sliding-pill-ready')) {
    el.classList.add('sliding-pill-ready')
  }
}

function scheduleSync(el, options) {
  const state = el[STATE_KEY]
  if (!state) return
  if (options?.immediate) state.pendingImmediate = true
  if (state.syncRaf) return
  state.syncRaf = requestAnimationFrame(() => {
    state.syncRaf = 0
    const immediate = state.pendingImmediate
    state.pendingImmediate = false
    syncThumb(el, { immediate })
  })
}

export const vSlidingPill = {
  mounted(el, binding) {
    if (!isRealDomElement(el)) return
    const computedPos = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el).position : ''
    if (!computedPos || computedPos === 'static') {
      el.style.position = 'relative'
    }
    el.classList.add('sliding-pill-host')
    applyThumbStyleFromOptions(el, binding?.value)

    const thumb = document.createElement('span')
    thumb.className = 'sliding-pill-thumb'
    thumb.setAttribute('aria-hidden', 'true')
    el.insertBefore(thumb, el.firstChild)

    const state = {
      thumb,
      positioned: false,
      capturedStyle: false,
      syncRaf: 0,
      enableRaf: 0,
      pendingImmediate: false,
      mutationObserver: null,
      resizeObserver: null
    }
    el[STATE_KEY] = state

    if (typeof MutationObserver === 'function') {
      state.mutationObserver = new MutationObserver(records => {
        const relevant = records.some(record => record.target !== thumb && !(record.target === el && record.type === 'attributes'))
        if (relevant) scheduleSync(el)
      })
      state.mutationObserver.observe(el, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['class', 'aria-pressed', 'aria-selected', 'aria-checked', 'aria-current']
      })
    }

    if (typeof ResizeObserver === 'function') {
      state.resizeObserver = new ResizeObserver(() => scheduleSync(el))
      state.resizeObserver.observe(el)
    }

    syncThumb(el, { immediate: true })
    if (document.fonts?.ready && typeof document.fonts.ready.then === 'function') {
      document.fonts.ready.then(() => {
        if (el[STATE_KEY]) scheduleSync(el, { immediate: !el[STATE_KEY].positioned })
      }).catch(() => {})
    }
  },
  updated(el, binding) {
    if (!isRealDomElement(el) || !el[STATE_KEY]) return
    applyThumbStyleFromOptions(el, binding?.value)
    scheduleSync(el)
  },
  unmounted(el) {
    const state = el?.[STATE_KEY]
    if (!state) return
    if (state.syncRaf) cancelAnimationFrame(state.syncRaf)
    if (state.enableRaf) cancelAnimationFrame(state.enableRaf)
    state.mutationObserver?.disconnect()
    state.resizeObserver?.disconnect()
    state.thumb?.remove()
    el.classList?.remove('sliding-pill-host', 'sliding-pill-ready')
    delete el[STATE_KEY]
  }
}

export default vSlidingPill
