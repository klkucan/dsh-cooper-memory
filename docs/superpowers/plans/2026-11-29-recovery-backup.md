# 记忆恢复 Implementation Plan

> For agentic workers: Use executing-plans for inline execution. Steps use checkbox syntax for tracking.

**Goal:** 让已有记忆库可备份、可回滚地重建。

**Architecture:** 写连接 `BEGIN IMMEDIATE` 先锁定；独立只读 SQLite 连接 `VACUUM INTO ?` 取得同一已提交状态的一致快照。事务内重建主表与版本表。

**Tech Stack:** Node.js ESM、node:sqlite、node:test。沿用当前工作区，不提交。

- [x] `test/rebuild-backup.test.mjs`：临时库断言 `new DatabaseSync(result.backupPath, {readOnly:true})` 包含旧快照，重建后 `PRAGMA foreign_key_check(memory_versions)` 为空。覆盖预览、同目录备份失败、插入异常、坏日志、锁与内存库。先 `node test/rebuild-backup.test.mjs` 观察失败。
- [x] `lib/journal.mjs`：在读取日志前持有写锁；检查已有行并创建唯一私有目录，通过第二连接备份，失败时回滚；仅移除记忆和版本记录，按回放状态插入当前快照；`finally` 恢复外键设置。保留 dryRun 报告。
- [x] `docs/DETAIL.md`、`CHANGELOG.md`：记录备份、失败处理和恢复历史边界。执行 `node scripts/check-recovery-baseline.mjs`，两个目标的 `problems` 应为空。运行所有离线回归和语法验证、检查最终差异。
