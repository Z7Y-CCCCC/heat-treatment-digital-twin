'use strict';

// Missing/invalid mode must not start a simulator or open a PLC connection.
function resolveDataMode(value, collectorInstalled) {
    if (value === 'simulation') return 'simulation';
    if (value === 'integrated_plc' && collectorInstalled) return 'integrated_plc';
    return 'external';
}

// Old metric_snapshots have no source tag. Never promote an old estimate to a
// live reading, even before the first scan after restart or a mode change.
function factoryFreshnessMs(state) {
    const devices = Array.isArray(state?.plcStatus?.devices) ? state.plcStatus.devices : [];
    let minInterval = Infinity;
    for (const device of devices) {
        if (!device || device.status === 'disabled' || device.noReadablePoints) continue;
        const candidates = [
            ...(Array.isArray(device.intervals) ? device.intervals : []),
            ...(Number.isFinite(Number(device.freshnessMs)) ? [Number(device.freshnessMs) / 3] : [])
        ].map(Number).filter(value => Number.isFinite(value) && value > 0);
        for (const interval of candidates) {
            if (interval < minInterval) minInterval = interval;
        }
    }
    return Number.isFinite(minInterval) ? Math.max(15000, minInterval * 3) : 15000;
}

function liveMetrics(factoryId, now = Date.now()) {
    const state = global.dataEngine?.getFactoryStatuses?.()?.[factoryId];
    const latest = state?.metricSummary;
    const age = now - Number(state?.collectorStatus?.lastFrameAt);
    const freshnessLimit = factoryFreshnessMs(state);
    if (!latest || state.collectorStatus?.status !== 'connected' || !(age >= 0 && age < freshnessLimit)
        || !['integrated_plc', 'simulation'].includes(state.mode)) return null;
    return { factory_id: factoryId, source_mode: state.mode,
        running_devices: latest.runningDevices, online_devices: latest.onlineDevices,
        alarm_devices: latest.alarmDevices, total_devices: latest.totalDevices };
}

// Separate new simulated alarm events without rewriting historical IDs,
// classifying untagged legacy events as verified PLC data, or hiding manual/system events.
function eventScopeSql(factoryId) {
    const simulation = global.dataEngine?.getFactoryStatuses?.()?.[factoryId]?.mode === 'simulation';
    return simulation ? "(event_type <> 'alarm' OR collector_event_id LIKE 'sim:%')"
        : "(collector_event_id IS NULL OR collector_event_id NOT LIKE 'sim:%')";
}

module.exports = { resolveDataMode, factoryFreshnessMs, liveMetrics, eventScopeSql };
