'use strict';
const { normalizeRecordTimestamp } = require('./dataRecordTime');
// Local only: a merged frame is for rendering, not a new observation of every field.
const observedFields = Symbol('observedFields');

function validityMs(intervalMs) {
    const interval = Number(intervalMs ?? 1000);
    return Number.isFinite(interval) && interval > 0 ? Math.max(6000, interval * 3) : 0;
}

function canonicalNumberText(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? String(number) : fallback;
}

function canonicalIntText(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? String(Math.round(number)) : fallback;
}

// Deterministic, cross-runtime (Node/Web/Unity) configuration fingerprint for a
// single point. Changing scale, offset, expression, data type, address, interval
// or alarm condition invalidates cached pre-edit readings for the same point ID.
function pointConfigVersion(point = {}) {
    return JSON.stringify([
        String(point.plc_tag ?? '').trim(),
        canonicalIntText(point.db_number, ''),
        canonicalIntText(point.db_byte_offset, ''),
        canonicalIntText(point.bit_offset, ''),
        String(point.data_type ?? '').trim().toUpperCase(),
        String(point.access_type || 'READ').trim().toUpperCase(),
        String(point.category ?? '').trim().toLowerCase(),
        String(point.value_role ?? '').trim(),
        String(point.name ?? '').trim(),
        canonicalNumberText(point.scale, '1'),
        canonicalNumberText(point.offset, '0'),
        String(point.expression ?? '').trim(),
        canonicalIntText(point.sample_interval_ms, '1000'),
        String(point.point_kind || 'normal').trim().toLowerCase(),
        String(point.alarm_condition || '!=0').replace(/\s+/g, '')
    ]);
}

// Never substitute the container frame's time for this point's sample time.
function sampleQuality(quality, timestampMs, intervalMs, status, now = Date.now()) {
    if (status?.online === false || quality === 'bad') return 'bad';
    // Older collectors have no independent communication flag.
    if (status?.online !== true && status?.quality === 'bad') return 'bad';
    if (status?.online !== true && status?.quality === 'stale') return 'stale';
    if (quality !== 'good') return ['stale', 'disabled', 'empty'].includes(quality) ? quality : 'unknown';
    if (!Number.isFinite(timestampMs) || timestampMs <= 0 || timestampMs > now + 5000) return 'unknown';
    const limit = validityMs(intervalMs);
    if (!limit) return 'unknown';
    return now - timestampMs > limit ? 'stale' : 'good';
}

function pointReason(quality, timestamp, interval, status, now = Date.now()) {
    if (quality === 'good') return '';
    if (status?.status === 'disabled') return '采集未启用';
    if (status?.status === 'offline') return 'PLC 通信离线';
    if (quality === 'bad') return '点位读取失败或返回值无效';
    if (!timestamp) return '缺少点位采样时间';
    if (timestamp > now + 5000) return '采样时间超前，请核对时钟';
    const limit = validityMs(interval);
    if (quality === 'stale' && limit && now - timestamp > limit)
        return `已 ${Math.floor((now - timestamp) / 1000)} 秒未更新，限时 ${limit / 1000} 秒`;
    return quality === 'stale' ? '采集端数据已过期' : '无法确认采样质量';
}

// Shared projection for the point monitor and data centre. Only the owner
// resolves protocol-specific field names and polling intervals.
function readSnapshotPoints(frame, deviceId, points, {mode, deviceStatus, stopped, plc, pollMs = 0}) {
    const now = Date.now();
    const simulated = mode === 'simulation';
    const snapshot = (simulated || plc) && String(frame?.furnace_id) === String(deviceId)
        && (frame?.sourceMode === mode || (plc && !frame?.sourceMode)) ? frame : null;
    const status = simulated ? snapshot?.status : deviceStatus;
    const communication = snapshot?.communicationOnline === false ? { online:false } : status;
    return {
        sourceMode:mode, deviceStatus, snapshotTimestamp:snapshot?.timestamp || null,
        points:points.map(point => {
            const group = plc ? plc._resolveCategory(point) : point.category || 'analog';
            const field = point.value_role || point.name;
            const meta = snapshot?.pointMeta?.[`${group}.${field}`];
            const interval = plc ? plc._resolveSampleInterval(point) : Math.max(Number(point.sample_interval_ms || 1000),pollMs);
            const writeOnly = String(point.access_type || 'READ').trim().toUpperCase() === 'WRITE';
            const wrongDevice = (plc || point.device_id != null) && String(point.device_id) !== String(deviceId);
            const matches = !stopped && !wrongDevice && !writeOnly && point.id != null && meta?.id != null
                && String(meta.id) === String(point.id)
                && (!meta.sourceMode || meta.sourceMode === mode)
                && (meta.configuredTag === undefined || meta.configuredTag === point.plc_tag)
                && (meta.configVersion === undefined || meta.configVersion === pointConfigVersion(point));
            const raw = matches ? snapshot[group]?.[field] : null;
            const lastReadAt = matches ? meta.timestamp || null : null;
            const quality = raw == null ? 'bad' : sampleQuality(snapshot.quality?.[group]?.[field],lastReadAt,interval,communication,now);
            return {
                ...point, sourceMode:mode, category_resolved:group, field_name:field,
                plc_address:(matches && meta.plc_address) || plc?._normalizePointAddress(point) || point.plc_tag || '',
                sample_interval_ms:interval, lastReadAt, value:quality === 'good' ? raw : null, quality,
                qualityReason:writeOnly ? '只写点位，不参与采集'
                    : stopped ? '采集已停止'
                    : mode === 'external' ? '外部接口模式，不读取 PLC 点位'
                    : wrongDevice || (meta && !matches) ? '采样与当前点位配置不匹配'
                    : !meta ? (deviceStatus?.message && ['disabled','offline','no_points'].includes(deviceStatus.status)
                        ? deviceStatus.message : '尚未收到该点采样')
                    : pointReason(quality,lastReadAt,interval,communication,now),
                ...(simulated ? { simulationManual:matches && meta.simulationManual === true,
                    simulationOverriddenAt:matches ? meta.simulationOverriddenAt || null : null } : {})
            };
        })
    };
}

function liveQuality(live, point, frame) {
    const updatedAt = normalizeRecordTimestamp(live?.lastReadAt);
    const quality = sampleQuality(live?.quality, Date.parse(updatedAt), point.sample_interval_ms, frame?.deviceStatus);
    return { quality, updatedAt, qualityReason: live?.qualityReason || (live
        ? pointReason(quality, Date.parse(updatedAt), point.sample_interval_ms, frame?.deviceStatus) : '') };
}
function disconnectedFrame(device) {
    const groups = new Set(['analog', 'status', 'digital', ...Object.keys(device.quality || {})]);
    const quality = {};
    for (const group of groups) {
        const keys = new Set([...Object.keys(device[group] || {}), ...Object.keys(device.quality?.[group] || {})]);
        quality[group] = Object.fromEntries([...keys].map(key => [key, 'bad']));
    }
    return { ...device, communicationOnline: false, connectionStatusTimestamp: Date.now(),
        status: { ...device.status, online: false }, quality,
        ...(device.alarmSummary ? { alarmSummary: { active: null, quality: 'unknown' } } : {}) };
}

module.exports = { sampleQuality, readSnapshotPoints, liveQuality, pointReason, validityMs, pointConfigVersion, observedFields, disconnectedFrame };
