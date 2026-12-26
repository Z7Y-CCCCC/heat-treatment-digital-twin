'use strict';
const { normalizeProtocol, sanitizePlcOptions } = require('./plcProtocolConfig');

// Physical ownership: a configured line (primary, rail, or lane) wins, even
// when an old workshop hint points elsewhere. Only devices without any line
// association may use the legacy JSON workshop hint.
function parseInstanceConfig(device) {
    let config = device?.instance_config;
    if (!config) return {};
    if (typeof config === 'string') {
        try { config = JSON.parse(config); } catch { return {}; }
    }
    return config && typeof config === 'object' && !Array.isArray(config) ? config : {};
}

function railLineId(device, config = parseInstanceConfig(device)) {
    return String(config?.railLineId || config?.laneLineId || '');
}

function workshopHint(device, config = parseInstanceConfig(device)) {
    return String(config?.workshop_id || config?.workshopId || '');
}

async function factoryScopeSets(db, factoryId) {
    const scopeRows = await db.all(
        'SELECT w.id AS workshop_id, l.id AS line_id FROM workshops w LEFT JOIN `lines` l ON l.workshop_id = w.id WHERE w.factory_id = ?',
        [factoryId]
    );
    const workshops = new Set();
    const lines = new Set();
    for (const row of scopeRows) {
        if (row.workshop_id != null) workshops.add(String(row.workshop_id));
        if (row.line_id != null) lines.add(String(row.line_id));
    }
    return { workshops, lines };
}

async function factoryDevices(db, factoryId, { deviceId, lineId, idsOnly = false } = {}) {
    if (!factoryId) return [];
    const columns = idsOnly ? 'd.id,d.line_id,d.instance_config' : 'd.*';
    const args = [];
    let where;
    if (deviceId) {
        where = 'd.id = ?';
        args.push(deviceId);
        if (lineId) { where += ' AND d.line_id = ?'; args.push(lineId); }
    } else if (lineId) {
        where = 'w.factory_id = ? AND d.line_id = ?';
        args.push(factoryId, lineId);
    } else {
        where = '(w.factory_id = ? OR d.line_id IS NULL OR d.line_id = ?)';
        args.push(factoryId, '');
    }
    const rows = await db.all(`SELECT ${columns}, w.factory_id AS owner_factory
        FROM devices d LEFT JOIN \`lines\` l ON l.id = d.line_id
        LEFT JOIN workshops w ON w.id = l.workshop_id
        WHERE ${where} ORDER BY d.line_id, d.sort_order ASC`, args);
    const scope = rows.some(d => !d.line_id) ? await factoryScopeSets(db, factoryId) : null;
    return rows.filter(d => {
        if (d.line_id) return String(d.owner_factory) === String(factoryId);
        const config = parseInstanceConfig(d);
        const associatedLine = railLineId(d, config);
        if (associatedLine) return scope.lines.has(associatedLine);
        return scope.workshops.has(workshopHint(d, config));
    }).map(({ owner_factory, ...device }) => device);
}

async function deviceInFactory(db, deviceId, factoryId) {
    if (!deviceId || !factoryId) return null;
    const rows = await factoryDevices(db, factoryId, { deviceId });
    return rows[0] || null;
}

async function deviceBelongsToFactory(db, device, factoryId) {
    if (!device || !factoryId) return false;
    if (device.line_id) {
        return Boolean(await db.get(`SELECT 1 FROM \`lines\` l JOIN workshops w ON w.id = l.workshop_id
            WHERE l.id = ? AND w.factory_id = ?`, [device.line_id, factoryId]));
    }
    const config = parseInstanceConfig(device);
    const associatedLine = railLineId(device, config);
    if (associatedLine) {
        return Boolean(await db.get(`SELECT 1 FROM \`lines\` l JOIN workshops w ON w.id = l.workshop_id
            WHERE l.id = ? AND w.factory_id = ?`, [associatedLine, factoryId]));
    }
    const workshopId = workshopHint(device, config);
    return Boolean(workshopId && await db.get('SELECT 1 FROM workshops WHERE id = ? AND factory_id = ?', [workshopId, factoryId]));
}

// Use only IDs returned by the scoped catalog. Keep the parameter count
// bounded on SQLite; never fall back to an unfiltered table on an empty scope.
async function factoryPoints(db, devices) {
    const ids = [...new Set(devices.map(d => String(d.id)))].sort();
    const points = [];
    for (let i = 0; i < ids.length; i += 500) {
        const batch = ids.slice(i, i + 500);
        const owned = new Set(batch);
        const rows = await db.all(`SELECT * FROM data_points WHERE device_id IN (${batch.map(() => '?').join(',')}) ORDER BY device_id, id ASC`, batch);
        for (const row of rows) if (owned.has(String(row.device_id))) points.push(row);
    }
    return points;
}

function publicDevice(device) {
    if (!device) return device;
    const protocol = normalizeProtocol(device.plc_protocol || 'S7');
    return { ...device, plc_protocol: protocol, plc_options: sanitizePlcOptions(protocol, device.plc_options) };
}

module.exports = { factoryDevices, factoryPoints, deviceInFactory, deviceBelongsToFactory, parseInstanceConfig, railLineId, workshopHint, publicDevice };
