# 采集与持久化边界

采集进程仍是唯一的 PLC / 模拟器读取者。所有工厂共用两条业务库写入通道：
报警独立一条，历史和周期指标共用另一条。写入线程只连接已初始化的业务库，
不初始化表、不恢复数据库、不读取 PLC，也不持有本地队列的确认权。

## 一帧的顺序

1. 按工厂、来源、会话和点位质量筛选，更新快照。仅当前实际观察到的有效报警读数参与边沿判断。
2. 报警边沿和观察状态在本地报警日志（`alarm-outbox.db`）中一起提交，然后通知显示通道。显示可以合并帧，不能用显示帧重建报警。
3. 依据采样时的历史策略和时间戳生成记录。每次扫描分块追加到独立的历史本地日志（`alarm-outbox.db.history`，独立 SQLite WAL，与报警日志隔离），每块最多 1024 条，整次追加使用一个事务。打开旧版单文件本地日志时会自动将残留的历史块分批迁移至 `.history` 文件。
4. 业务库写入线程在事务内分批写历史（多块合批，单次最多 4096 条，每条 SQL 最多 128 行）；每次回放前先在写线程让出给待处理报警，保证报警写库优先。报警恢复时更新触发记录、插入恢复记录的原子性不变。
5. 业务库成功提交后采集进程才删除相应日志。确认丢失时按原有采样键、事件键重放，不根据重启后的当前模式重新判断来源。进程退出时未送达的数据保留在本地日志。

## 磁盘容量保护

- 本地历史日志与本地 SQLite 业务库所在磁盘均受准入保护（`historyCapacity.js`）：可用空间 ≤ 512 MiB（或无法读取可用空间）时暂停新的历史块与指标快照写入，并累计本次未入队的 `historyStorageStatus.gap` 计数，为报警日志与预分配应急区留出余量；可用空间恢复至 > 768 MiB 后自动恢复，已有积压保持不删，待业务库恢复后继续回放。
- 该保护属于准入控制而非硬配额，不替代独立的报警应急日志（`.reserve`），报警提交始终不受历史容量门限拦截。

## 运维注意

- 业务库超时不应阻塞采集线程。两条通道仍可能竞争同一业务库的写锁。报警的本地提交和历史块追加均使用 `synchronous = FULL` 写入本地磁盘；不能把内存投递当成已持久化。
- 监控各工厂的 `historyStorageStatus.pendingSamples`、`historyStorageStatus.gap`、`eventStorageStatus.pendingEvents`、`heldBatches`、`volatileBatches`、`unpersistedBatches`、错误状态和日志盘可用空间（后台采集状态接口 `collectorHealth` 与管理面板 `CollectorRuntimePanel` 均已透出异常与积压告警）。连续增长说明写入能力不足；不要删除日志文件（含 `.history` 与 `.reserve`）或手工清队列。
- 本地日志和应急区都不可写时，内存中的报警无法抵抗突然断电；PLC 在两次有效采样之间发生并结束的报警也无法从当前 BOOL 值还原。
- 旧版按行排队的历史仍会优先回放。正式备份（`snapshotAlarmOutbox`）会在备份副本中同时展开原有历史块与独立 `.history` 日志块为逐行 `pending_point_sample` 格式并验证。旧程序不能直接消费新版未回放的历史块，回退前必须停止新采样、确认积压清零并完成已验证的备份。

## 隔离复测

在不含现场配置、数据库和上传目录的测试副本中，使用测试依赖及独立临时可写目录（通过 `RELEASE_TEST_OUTPUT_ROOT` 指定，避免落入 OneDrive 同步目录）：

```text
node --test backend/scripts/history-capacity-test.cjs
node backend/scripts/telemetry-load-test.cjs
node backend/scripts/telemetry-load-test.cjs --sustained
node backend/scripts/telemetry-load-test.cjs --burst
node backend/scripts/telemetry-load-test.cjs --soak
node backend/scripts/telemetry-recovery-test.cjs
node --test backend/scripts/telemetry-loopback-test.mjs
```

压力脚本的 16 个接收端是模拟发送端；真实回环连接由最后一项单独验证。
高压用例是 40 轮、每轮 2000 点、目标间隔 100 ms，检查调度延迟、唯一历史键和报警配对；`--sustained`（4 秒 × 2000 点）与 `--burst`（12 秒 × 2000 点）验证持续与突发吞吐下积压回落。
`--soak`（3 分钟 × 200 点，含 30 秒业务库阻断与 150 秒恢复）验证 360,000 条样本与 900 对报警 100% 完整落库与积压归零；但需注意，在 Windows NTFS 上，主线程同步执行 `synchronous = FULL`（`FlushFileBuffers`）在数千次连续落盘中仍可能偶发 1 次数百毫秒级的操作系统刷盘抖动（可能触发 100 ms 硬实时单帧超限报错），这属于同步刷盘持久性与单帧硬实时之间的固有权衡。它不代表现场 PLC 响应周期，也不是持续吞吐保证。若峰值积压在持续负载下不能回落，应先做现场等效容量测试，不得以降低持久性或吞掉报警换取通过。
