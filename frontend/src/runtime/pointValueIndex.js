// Stable presentation identities: a PLC scan for one device must not replace
// every other point prop and rerender all dashboard cards. No sampling, clock
// rewriting or throttling: every supplied observation is applied in order.
function validityWindowMs(meta, point) {
  const ttl = Number(meta?.ttlMs)
  if (Number.isFinite(ttl) && ttl > 0) return ttl
  const interval = Number(meta?.sample_interval_ms ?? point?.sample_interval_ms ?? 1000)
  return Number.isFinite(interval) && interval > 0 ? Math.max(6000, interval * 3) : 6000
}

export function createPointValueIndex(wrap = value => value) {
  const records = wrap({}), devices = new Map()
  let nextExpiry = Infinity
  function expire(now = Date.now()) {
    if (now <= nextExpiry) return
    nextExpiry = Infinity
    for (const cache of devices.values()) {
      if (cache.deadline < now) {
        cache.deadline = Infinity
        for (const entry of cache.entries) {
          if (entry.deadline < now) {
            entry.record.quality = 'stale'
            entry.record.value = null
            entry.deadline = Infinity
          }
          cache.deadline = Math.min(cache.deadline, entry.deadline)
        }
      }
      nextExpiry = Math.min(nextExpiry, cache.deadline)
    }
  }
  let pointVisits = 0
  function update(rows, now = Date.now()) {
    const retained = new Set(rows.map(row => String(row.id)))
    for (const [id, cache] of devices) if (!retained.has(id)) {
      for (const key of cache.keys) delete records[key]
      devices.delete(id)
    }
    for (const row of rows) {
      const id = String(row.id), frame = row.frame || null, quality = row.quality || 'bad'
      let cache = devices.get(id)
      const definitionsChanged = !cache || cache.revision !== row.revision || cache.points !== row.points
      if (!definitionsChanged && cache.frame === frame && cache.quality === quality) continue
      if (definitionsChanged) {
        const previous = new Map(cache?.entries.map(entry => [String(entry.point.id), entry.sample]))
        if (cache) for (const key of cache.keys) delete records[key]
        cache = { revision: row.revision, points: row.points, keys: [], entries: [] }
        for (const point of row.points || []) {
          const record = wrap({ ...point }), keys = [String(point.id), `${id}:${point.id}`]
          for (const key of keys) { records[key] = record; cache.keys.push(key) }
          cache.entries.push({ point, record, deadline: Infinity, sample: previous.get(String(point.id)) })
        }
        devices.set(id, cache)
      }
      const receivedAt = Number.isFinite(row.receivedAt) ? row.receivedAt : now
      const frameTimestamp = Number(frame?.timestamp)
      const hasFrameClock = Number.isFinite(frameTimestamp) && frameTimestamp > 0
      cache.deadline = Infinity
      for (const entry of cache.entries) {
        const { point, record } = entry
        pointVisits++
        const category = point.category || point.category_resolved || 'analog', field = point.value_role || point.name
        const meta = frame?.pointMeta?.[`${category}.${field}`]
        const plc = meta?.sourceMode === 'integrated_plc' || frame?.sourceMode === 'integrated_plc'
        const metaTimestamp = Number(meta?.timestamp)
        const hasMetaTimestamp = Number.isFinite(metaTimestamp) && metaTimestamp > 0
        const mismatch = (frame?.furnace_id != null && String(frame.furnace_id) !== id)
          || (meta?.id != null && String(meta.id) !== String(point.id))
          || (meta?.configuredTag != null && point.plc_tag != null && meta.configuredTag !== point.plc_tag)
          || (point.config_version != null && meta?.configVersion !== undefined && meta.configVersion !== point.config_version)
          || String(point.access_type || '').trim().toUpperCase() === 'WRITE'
          || (plc && (!meta?.id || !hasMetaTimestamp))
        let status = frame?.quality?.[category]?.[field] || (plc ? 'unknown' : quality)
        let deadline = Infinity
        if (!mismatch && status === 'good') {
          const hasExpiresAt = meta?.expiresAt != null && Number.isFinite(Number(meta.expiresAt))
          if (hasExpiresAt) {
            const expiresAt = Number(meta.expiresAt)
            if (hasMetaTimestamp && expiresAt < metaTimestamp) {
              status = 'bad'
            } else if (hasFrameClock) {
              if (hasMetaTimestamp && metaTimestamp > frameTimestamp + 5000) status = 'unknown'
              else deadline = receivedAt + (expiresAt - frameTimestamp)
            } else {
              deadline = expiresAt
            }
          } else if (plc || hasMetaTimestamp) {
            // Legacy collector frames without expiresAt still enforce local
            // expiration from sample_interval_ms relative to receipt time.
            const ttlMs = validityWindowMs(meta, point)
            if (hasFrameClock && hasMetaTimestamp) {
              const ageAtEmission = frameTimestamp - metaTimestamp
              if (ageAtEmission < -5000) status = 'unknown'
              else deadline = receivedAt + (ttlMs - Math.max(0, ageAtEmission))
            } else {
              deadline = receivedAt + ttlMs
            }
          }
        }
        // Identity survives JSON copies and sibling scans. Keep the original
        // deadline even after expire() removes an entry from the timer queue.
        if (!frame) entry.sample = null
        if (!mismatch && hasMetaTimestamp && status === 'good') {
          const old = entry.sample
          const sequence = meta.sampleSequence
          if (old && old.session === frame.sessionId && old.factory === frame.factoryId && old.mode === frame.sourceMode) {
            const order = sequence != null && old.sequence != null ? sequence - old.sequence : metaTimestamp - old.timestamp
            if (order < 0) {
              cache.deadline = Math.min(cache.deadline, entry.deadline)
              continue
            }
            if (order === 0) deadline = Math.min(deadline, old.deadline)
          }
          entry.sample = { session: frame.sessionId, factory: frame.factoryId, mode: frame.sourceMode, sequence, timestamp: metaTimestamp, deadline }
          if (deadline < now) status = 'stale'
        }
        entry.deadline = !mismatch && status === 'good' ? deadline : Infinity
        cache.deadline = Math.min(cache.deadline, entry.deadline)
        record.quality = mismatch ? 'bad' : status
        record.value = mismatch || ((plc || hasMetaTimestamp) && status !== 'good') ? null : frame?.[category]?.[field]
        record.device_id = row.id
        record.sourceMode = frame?.sourceMode || meta?.sourceMode || point.sourceMode
        record.lastReadAt = mismatch ? null : meta?.timestamp || meta?.lastReadAt || (plc ? null : frame?.timestamp) || null
      }
      nextExpiry = Math.min(nextExpiry, cache.deadline)
      cache.frame = frame; cache.quality = quality
    }
    expire(now)
    return records
  }
  return { records, update, expire, get pointVisits() { return pointVisits } }
}
