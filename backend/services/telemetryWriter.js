'use strict';
const { Worker, parentPort, workerData } = require('node:worker_threads');
const ROLE = 'collector-telemetry-writer';

// Only the collector owns the durable outbox. A worker receives one delivery
// at a time, never the source connection, journal handle or acknowledgement.
if (workerData?.role === ROLE) {
    const { deliverTelemetry } = require('./telemetryDelivery');
    const database = require('../db/database');
    const { assertNoPendingSiteRecovery } = require('./siteRecoveryIntent');
    parentPort.on('message', async ({ type, payload }) => {
        try {
            assertNoPendingSiteRecovery();
            await deliverTelemetry(database, type, payload);
            parentPort.postMessage({ committed: true });
        } catch (error) {
            parentPort.postMessage({ error: String(error.message || error), code: error.code || null });
        }
    });
}

class DeliveryLane {
    constructor() {
        this.queue = [];
        this.worker = null;
        this.closed = false;
        // Start the isolate before the first PLC callback. Opening the
        // business connection remains lazy and happens only in the worker.
        this.pump();
    }
    send(type, payload) {
        // Overflow is a failed delivery, not an acknowledgement. Durable rows
        // remain in the journal and the existing retry timer picks them up.
        if (this.closed || this.queue.length >= 64) return Promise.reject(Error('Telemetry writer unavailable or busy'));
        return new Promise((resolve, reject) => {
            this.queue.push({ type, payload, resolve, reject });
            if (this.queue.length === 1) this.pump();
        });
    }
    pump() {
        if (this.closed) return;
        try {
            if (!this.worker) {
                const worker = this.worker = new Worker(__filename, { workerData: { role: ROLE } });
                worker.on('message', result => {
                    if (worker !== this.worker) return;
                    const job = this.queue.shift();
                    if (result.committed === true) job.resolve();
                    else {
                        const err = Error(result.error || 'Telemetry commit not confirmed');
                        if (result.code) err.code = result.code;
                        job.reject(err);
                    }
                    this.pump();
                });
                worker.on('error', error => { if (worker === this.worker) this.fail(error); });
                worker.on('exit', code => {
                    if (worker === this.worker) this.fail(Error('Telemetry worker exited: ' + code));
                });
            }
            if (!this.queue.length) return;
            const { type, payload } = this.queue[0];
            this.worker.postMessage({ type, payload });
        } catch (error) { this.fail(error); }
    }
    fail(error) {
        const worker = this.worker;
        this.worker = null;
        for (const job of this.queue.splice(0)) job.reject(error);
        return worker?.terminate();
    }
    close() {
        this.closed = true;
        return this.fail(Error('Telemetry writer closed'));
    }
}

class TelemetryWriter {
    constructor() {
        this.alarms = new DeliveryLane();
        this.history = new DeliveryLane();
    }
    async send(type, payload) {
        if (type === 'alarm') return this.alarms.send(type, payload);
        // Both connections can contend for SQLite's single writer lock.
        // Give a waiting alarm one busy-retry window between catch-up batches;
        // never wait on its commit (an alarm outage must not starve history).
        if (this.alarms.queue.length) await new Promise(resolve => setTimeout(resolve, 10));
        return this.history.send(type, payload);
    }
    close() { return Promise.all([this.alarms.close(), this.history.close()]); }
}
module.exports = { TelemetryWriter };
