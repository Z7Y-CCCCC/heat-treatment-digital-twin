'use strict';
const fs = require('node:fs');
const path = require('node:path');

const MiB = 1024 * 1024;
const RESERVE = 512 * MiB, RESUME = 768 * MiB;

// Admission control, not a disk quota. The separate preallocated emergency
// alarm journal is still needed for abrupt ENOSPC/IO errors between checks.
class HistoryCapacity {
    constructor(filename, stat = fs.statfsSync) {
        this.directory = path.dirname(path.resolve(filename));
        this.stat = stat;
        this.paused = false;
    }
    check(requestBytes = 0) {
        let available;
        try {
            const { bavail, bsize } = this.stat(this.directory);
            available = Number(bavail) * Number(bsize);
        } catch { /* unknown capacity must not consume the alarm reserve */ }
        const threshold = Math.max(this.paused ? RESUME : RESERVE, RESERVE + requestBytes);
        this.paused = !Number.isFinite(available) || available <= threshold;
        if (this.paused) {
            const reason = Number.isFinite(available) ? '磁盘空间不足' : '无法确认磁盘剩余空间';
            throw Object.assign(Error(reason + '，暂停历史写入以保护报警记录'), { code:'HISTORY_DISK_RESERVE' });
        }
    }
}
module.exports = { HistoryCapacity };
