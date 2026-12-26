/** A single cancellable GPU loop, shared by mount/KeepAlive activation. */
export function createRenderLoop(render, { requestFrame = callback => requestAnimationFrame(callback), cancelFrame = id => cancelAnimationFrame(id) } = {}) {
    let running = false, disposed = false, pending = null, generation = 0
    const tick = current => {
        if (current !== generation) return
        pending = null
        if (!running || disposed) return
        render()
        if (current === generation && running && !disposed) pending = requestFrame(() => tick(current))
    }
    const pause = () => { running = false; generation++; if (pending !== null) cancelFrame(pending); pending = null }
    return {
        start() { if (!running && !disposed) { running = true; tick(++generation) } },
        pause,
        dispose() { pause(); disposed = true },
        get running() { return running && !disposed }
    }
}
