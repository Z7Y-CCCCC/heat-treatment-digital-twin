'use strict';

const KEY = 'history_policy_v1';
const HOUR_MS = 3600000, DAY_MS = 24 * HOUR_MS;
const DEFAULT_POLICY = Object.freeze({ version: 1, recentEnabled: true, recentHours: 24, metricMode: 'finite', metricDays: 90 });
const POINT_MODES = new Set(['recent', 'off', 'finite', 'permanent']);

function integer(value, min, max, label) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw Error(`${label}须为 ${min}～${max} 之间的整数`);
    return value;
}
function normalizePolicy(input = DEFAULT_POLICY) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !Object.hasOwn(DEFAULT_POLICY, key))) throw Error('历史记录策略格式无效');
    const policy = { ...DEFAULT_POLICY, ...input };
    if (policy.version !== 1 || typeof policy.recentEnabled !== 'boolean' || !['off', 'finite', 'permanent'].includes(policy.metricMode)) throw Error('历史记录开关或模式无效');
    integer(policy.recentHours, 1, 720, '近期趋势保留小时数');
    integer(policy.metricDays, 1, 36500, '指标保留天数');
    return policy;
}
function parsePolicy(value) { return normalizePolicy(value ? JSON.parse(value) : DEFAULT_POLICY); }
function normalizePointPolicy(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['mode', 'days'].includes(key))) throw Error('点位历史策略格式无效');
    const mode = input.mode ?? 'recent', days = input.days ?? 30;
    if (!POINT_MODES.has(mode)) throw Error('点位历史模式无效');
    integer(days, 1, 36500, '点位保留天数');
    return { mode, days };
}
async function readPolicy(db, factoryId) {
    const row = await db.get('SELECT value FROM factory_settings WHERE factory_id=? AND `key`=?', [factoryId, KEY]);
    return parsePolicy(row?.value);
}
const { factoryDevices, factoryPoints } = require('./factoryRead');
async function readHistoryPoints(db, factoryId, deviceId = '') {
    if (!factoryId) return [];
    const devices = await factoryDevices(db, factoryId, { deviceId });
    if (!devices.length) return [];
    const deviceNames = new Map(devices.map(d => [String(d.id), d.name]));
    const points = await factoryPoints(db, devices);
    return points.map(p => ({
        id: p.id, device_id: p.device_id, name: p.name, label: p.label,
        history_mode: p.history_mode, history_days: p.history_days,
        device_name: deviceNames.get(String(p.device_id)) || ''
    })).sort((a, b) => String(a.device_name || '').localeCompare(String(b.device_name || '')) || Number(a.id) - Number(b.id));
}
function sampleRetention(policy, point = { mode: 'recent', days: 30 }, timestamp) {
    if (point.mode === 'off') return { record: false, retentionUntil: null };
    if (point.mode === 'permanent') return { record: true, retentionUntil: null };
    const recent = policy.recentEnabled ? policy.recentHours * HOUR_MS : 0;
    const duration = Math.max(recent, point.mode === 'finite' ? point.days * DAY_MS : 0);
    return { record: duration > 0, retentionUntil: duration ? timestamp + duration : null };
}
function pointRetention(policy, points, deviceId, pointId, timestamp) {
    const point = points.get(String(pointId));
    // A configuration cannot apply to a different device's context.
    return sampleRetention(policy, point?.deviceId === deviceId ? point : undefined, timestamp);
}
module.exports = { KEY, DEFAULT_POLICY, normalizePolicy, parsePolicy, normalizePointPolicy, readPolicy, readHistoryPoints, sampleRetention, pointRetention, DAY_MS };
