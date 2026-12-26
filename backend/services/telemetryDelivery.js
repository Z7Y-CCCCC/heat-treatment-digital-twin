'use strict';
const { alarmEventValue } = require('./pointAlarm');
const { decodeHistoryBlock } = require('./pointHistory');
const { HistoryCapacity } = require('./historyCapacity');
let businessSpace, businessFile;

async function insertSamples(tx, records, sqlite) {
    // Bind at most 128 * 13 parameters, including on SQL Server. SQLite can
    // target just the primary key; other constraint failures must roll back.
    if (!sqlite) {
        const keys = records.map(r => r.sampleKey);
        const rows = await tx.all(`SELECT sample_key FROM point_samples WHERE sample_key IN (${keys.map(() => '?').join(',')})`, keys);
        const existing = new Set(rows.map(row => row.sample_key));
        records = records.filter(row => !existing.has(row.sampleKey));
        if (!records.length) return;
    }
    await tx.run(`INSERT INTO point_samples (sample_key,factory_id,device_id,point_id,point_key,point_name,unit,source_mode,sampled_at,value_json,value_number,quality,retention_until)
        VALUES ${records.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}
        ${sqlite ? 'ON CONFLICT(sample_key) DO NOTHING' : ''}`,
        records.flatMap(r => [r.sampleKey,r.factoryId,r.deviceId,r.pointId,r.pointKey,r.pointName,r.unit,r.sourceMode,
            r.sampledAt,r.valueJson,r.valueNumber,r.quality,r.retentionUntil ?? null]));
}

// The direct adapter (display-only runtime and injected test databases) and
// the collector workers share the same idempotence keys and commit boundaries.
async function deliverTelemetry({ getDb, getDbStatus }, type, payload, active = () => true) {
    const db = await getDb();
    if (!active()) return;
    const status = getDbStatus?.();
    const filename = status?.config?.filename;
    if (type !== 'alarm' && status?.type === 'sqlite' && filename && filename !== ':memory:') {
        if (businessFile !== filename) {
            businessSpace = new HistoryCapacity(filename);
            businessFile = filename;
        }
        businessSpace.check(64 * 1024 * 1024);
    }
    if (type === 'metrics') {
        await db.run(`INSERT INTO metric_snapshots (
            factory_id, current_output, daily_target, overall_oee, energy_consumption,
            running_devices, alarm_devices, online_devices, total_devices, retention_until
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, payload);
        return;
    }
    if (type === 'history' || type === 'block') {
        const sqlite = status?.type === 'sqlite';
        let records = type === 'history' ? payload : payload.blocks.flatMap(block => decodeHistoryBlock(payload.factoryId, block));
        if (!sqlite && type === 'block') {
            const seen = new Set();
            records = records.filter(r => !seen.has(r.sampleKey) && seen.add(r.sampleKey));
        }
        await db.transaction(async tx => {
            for (let i = 0; i < records.length; i += 128)
                await insertSamples(tx, records.slice(i, i + 128), sqlite);
        });
        return;
    }
    if (type !== 'alarm') throw Error('Unknown telemetry operation');
    const event = payload;
    // Source travels with the queued event, never infer it from the
    // running mode when a delayed write is retried.
    const prefix = event.sourceMode === 'simulation' ? 'sim:' : '';
    const eventId = prefix + event.eventKey;
    const existing = await db.get('SELECT collector_event_id FROM event_logs WHERE collector_event_id = ?', [eventId]);
    if (!active()) return;
    const value = event.pointId ? alarmEventValue(event) : String(event.alarm);
    const save = async client => {
        if (event.pointId && !event.alarm) {
            await client.run('UPDATE event_logs SET value=? WHERE factory_id=? AND collector_event_id=?',
                [value, event.factoryId, prefix + event.occurrenceId]);
        }
        if (existing?.collector_event_id === eventId) return;
        // The unique collector key handles a commit followed by
        // a lost response/crash before the local acknowledgement.
        await client.run(`INSERT INTO event_logs (
            factory_id, event_type, level, source_id, title, message, value, quality, collector_event_id, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            event.factoryId, 'alarm', event.alarm ? 'critical' : 'info', event.deviceId,
            `${event.deviceName} ${event.alarm ? '报警触发' : '报警恢复'}`.slice(0, 255),
            event.pointId ? event.alarmText : event.alarm ? '设备实时数据出现报警状态' : '报警状态已恢复',
            value, event.quality, eventId,
            new Date(event.occurredAt + ((status?.type || 'sqlite') === 'sqlite' ? 0 : 8 * 3600000)).toISOString().slice(0, 19).replace('T', ' ')
        ]);
    };
    // Never expose a closed trigger without its recovery row.
    if (event.pointId && !event.alarm) await db.transaction(save);
    else await save(db);
}
module.exports = { deliverTelemetry };
