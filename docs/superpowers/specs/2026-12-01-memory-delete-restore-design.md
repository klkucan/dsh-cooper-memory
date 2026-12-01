# 人工删除错误记忆与恢复设计

## 目标

为人工判断错误的记忆提供可恢复、可审计的软删除能力，并让核心 API、CLI、MCP、Web 的行为保持一致。当前版本保持 `0.6.2`，不做 npm 发布，不改变 SQLite schema。

## 已确认决策

- 采用软删除，不物理删除正文或历史版本。
- 删除后的记忆状态为 `deleted`，默认不参与列表、召回、画像、场景、自动去重和自动维护。
- 保留删除时间、操作者、备注，并写入 `memory_versions` 与 journal。
- 支持恢复已删除记忆；恢复也记录操作者、时间和备注。
- 若删除的记忆曾经替代旧记忆，删除时在同一事务中恢复它替代的旧记忆为 `active`，清理旧记忆的 `superseded_by`。
- 若目标记忆被其他记忆替代，不自动恢复整条后继链，避免一次删除激活多个候选。
- 删除和恢复通过核心函数、CLI、MCP、Web 全部暴露。
- `memory_list --status deleted` 和 Web `status=deleted` 可查看已删除记录。
- 不增加数据库 schema；沿用现有 `memories.status`、`memory_versions` 和 journal 的字段/操作格式，避免迁移。

## 核心 API 与状态规则

新增：

```js
 deleteMemory(db, id, { editor = 'user', note = '' } = {})
 restoreMemory(db, id, { editor = 'user', note = '' } = {})
```

`deleteMemory`：

1. 读取目标；不存在报错。
2. 只有 `pending`、`active`、`rejected`、`superseded` 可删除；已 `deleted` 重复删除返回明确错误。
3. 在事务中更新目标 `status='deleted'`、推进 `version`，写 `memory_versions` 快照。
4. 若目标有 `supersedes_id`，且被替代旧记忆当前为 `superseded` 且 `superseded_by=目标 id`，恢复旧记忆为 `active`、清空 `superseded_by`，推进旧记忆版本并写快照。
5. 提交后写一条目标 delete journal；恢复旧记忆时写 status journal。journal 失败遵循现有 append 错误语义，不伪造数据库回滚。

`restoreMemory`：

1. 只允许 `status='deleted'`，否则明确报错。
2. 恢复为删除前状态：删除前为 `active`/`pending`/`rejected`/`superseded` 时写入该状态；若旧状态缺少可恢复元数据，安全恢复为 `pending`。
3. 若恢复为 `superseded`，仅当 `superseded_by` 目标仍存在且非 deleted 时恢复链接，否则恢复为 `pending` 并清空链接，避免悬挂状态。
4. 推进版本、写 `memory_versions`，提交后写 restore journal。

由于现有表没有 dedicated deleted metadata 列，删除前状态、操作者、备注写入版本 `note` 和 journal payload；恢复读取最近一次删除版本/journal 可还原前状态。实现必须在无法可靠还原时选择 `pending`，不得自动激活不确定记忆。

所有召回 SQL/JS 过滤都必须排除 `deleted`；现有 `status IN ('pending','active')` 的路径保持安全。列表接口允许显式查询 `deleted`。

## 入口

### CLI

- `delete <id> [--note <text>]` 调用 `deleteMemory`。
- `restore-deleted <id> [--note <text>]` 调用 `restoreMemory`。
- `list`/`stats` 的默认输出不显示 deleted；已有 `--status deleted` 可查看。
- 命令失败返回非零并输出可读错误。

### MCP

新增工具：

- `memory_delete`: `{ id: number, note?: string }`
- `memory_restore`: `{ id: number, note?: string }`

运行时校验正整数 id、字符串备注长度上限；错误沿用当前 MCP stdio 约定，封装为 `result.isError=true` 的工具结果（不改变既有客户端兼容性）。工具描述说明这是软删除，可恢复。

### Web

新增 POST：

- `/api/delete` body `{id, note?}`
- `/api/restore` body `{id, note?}`

`/api/memories?status=deleted` 可查看删除记录；默认仍不把 deleted 混入普通列表。沿用现有 body 限制和错误响应风格。

## 测试策略

先写失败测试，再实现：

1. 核心：删除 active/pending/rejected，版本递增、快照/journal 状态、默认 recall/list 排除、deleted 可查询。
2. 关系：删除替代记忆恢复旧 active；被后继替代时不误激活链。
3. 恢复：恢复为原状态；悬挂替代链接安全降为 pending；重复删除/非 deleted 恢复报错。
4. 重建：journal replay 后 deleted 状态、版本快照和关系一致。
5. CLI：delete/restore-deleted 命令退出码与输出。
6. MCP/Web：工具/路由调用核心并返回成功、参数错误和不存在错误。
7. 回归：现有全量测试与 recovery baseline 不退化。

测试使用临时 SQLite/JSONL 和现有离线测试约定，不访问真实 `~/.dsh-memory`、不调用真实模型、不做 npm 发布。

## 风险与边界

- 软删除不会从 SQLite 或备份中抹除正文；若用户要求隐私彻底清除，应另行设计硬删除/数据清理功能。
- journal 是追加式审计记录；重建只保留当前状态快照，不恢复被删除条目的旧历史，完整历史仍在备份/journal 中。
- 不在本次工作中修复既有 Web 认证、MCP 全局限流等独立安全问题。
