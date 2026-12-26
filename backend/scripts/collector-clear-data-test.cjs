'use strict';
// Isolated regression test for POST /api/collector/clear-data (plugin uninstall cleanup options).
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { createSmokeSandbox, stopOwnedSmokeProcess } = require('../../desktop/scripts/smoke-sandbox.cjs');
const { BACKEND_DIR, findFreePort, startLoggedProcess, waitForHttp, waitForExit } = require('./integration-test-utils.cjs');

let server;
(async () => {
    const sandbox = await createSmokeSandbox('collector-clear-data');
    const db = new Database(sandbox.filename);
    const factory = db.prepare('SELECT id FROM factories LIMIT 1').get();
    const device = db.prepare('SELECT id FROM devices LIMIT 1').get();
    assert.ok(factory && device, 'smoke sandbox must have factory and device fixtures');
    db.prepare('UPDATE devices SET plc_enabled = 1 WHERE id = ?').run(device.id);
    db.prepare("INSERT OR REPLACE INTO factory_settings(factory_id, `key`, value) VALUES (?, 'data_mode', 'integrated_plc')").run(factory.id);
    db.prepare("INSERT OR REPLACE INTO settings(`key`, value) VALUES ('data_mode', 'integrated_plc')").run();
    db.prepare(`INSERT INTO point_samples (sample_key, factory_id, device_id, point_id, point_key, point_name, unit, source_mode, sampled_at, value_json, value_number, quality)
        VALUES (?, ?, ?, 'pt_test_1', 'temp.pv', '炉温', '℃', 'integrated_plc', ?, '820', 820, 'good')`)
        .run(crypto.randomBytes(16).toString('hex'), factory.id, device.id, Date.now());
    db.prepare(`INSERT INTO event_logs (factory_id, event_type, level, source_id, title, message)
        VALUES (?, 'alarm', 'warning', ?, '测试报警', 'test alarm')`).run(factory.id, device.id);
    db.prepare(`INSERT INTO metric_snapshots (factory_id, current_output, running_devices)
        VALUES (?, 100, 1)`).run(factory.id);
    const beforeFactories = db.prepare('SELECT COUNT(*) AS n FROM factories').get().n;
    const beforeDevices = db.prepare('SELECT COUNT(*) AS n FROM devices').get().n;
    const beforePoints = db.prepare('SELECT COUNT(*) AS n FROM data_points').get().n;
    assert.ok(beforePoints > 0, 'smoke sandbox must have data_points');
    db.close();

    const port = await findFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const shutdown = crypto.randomBytes(32).toString('hex');
    server = startLoggedProcess(process.execPath, ['server.js'], {
        cwd: BACKEND_DIR,
        env: { ...sandbox.env, PORT: String(port), HOST: '127.0.0.1', DESKTOP_SHUTDOWN_TOKEN: shutdown },
        logFile: path.join(sandbox.directory, 'backend.log')
    });
    await waitForHttp(`${origin}/api/health`);

    const postClear = async (body, expected = 200) => {
        const res = await fetch(`${origin}/api/collector/clear-data`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Admin-Token': sandbox.env.ADMIN_API_TOKEN,
                'X-Factory-ID': factory.id
            },
            body: JSON.stringify(body)
        });
        const json = await res.json();
        assert.equal(res.status, expected, JSON.stringify(json));
        return json;
    };

    // 1. No-op when both options are false preserves everything
    const noop = await postClear({ clearHistory: false, clearPointConfig: false });
    assert.deepEqual(noop.cleared, { history: false, pointConfig: false });

    // 2. Selective clearHistory wipes only history tables and resets integrated_plc -> external
    const hist = await postClear({ clearHistory: true, clearPointConfig: false });
    assert.equal(hist.success, true);
    assert.ok(hist.counts.pointSamples >= 1);
    assert.ok(hist.counts.eventLogs >= 1);
    assert.ok(hist.counts.metricSnapshots >= 1);
    assert.equal(hist.counts.dataPoints, 0);

    // 3. Selective clearPointConfig wipes data_points and disables devices.plc_enabled without deleting devices/factories
    const pts = await postClear({ clearHistory: false, clearPointConfig: true });
    assert.equal(pts.success, true);
    assert.equal(pts.counts.dataPoints, beforePoints);
    assert.ok(pts.counts.devicesReset >= 1);

    const stopRes = await fetch(`${origin}/api/internal/shutdown`, {
        method: 'POST',
        headers: { 'X-Shutdown-Token': shutdown }
    });
    assert.equal(stopRes.status, 202);
    assert.equal(await waitForExit(server, 15000), 0);
    server = null;

    const verify = new Database(sandbox.filename, { readonly: true });
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM point_samples').get().n, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM event_logs').get().n, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM metric_snapshots').get().n, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM data_points').get().n, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM devices WHERE plc_enabled <> 0').get().n, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM factories').get().n, beforeFactories);
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM devices').get().n, beforeDevices);
    assert.equal(verify.prepare("SELECT value FROM settings WHERE `key` = 'data_mode'").get().value, 'external');
    assert.equal(verify.prepare("SELECT value FROM factory_settings WHERE factory_id = ? AND `key` = 'data_mode'").get(factory.id).value, 'external');
    verify.close();
    console.log('PASS collector-clear-data-test');
})().catch(error => {
    console.error(error.stack || String(error));
    process.exitCode = 1;
}).finally(async () => {
    await stopOwnedSmokeProcess(server);
});
