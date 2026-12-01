# 记忆删除与恢复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为人工判断错误的记忆提供可恢复、可审计的软删除，并通过核心 API、CLI、MCP、Web 暴露一致的删除/恢复行为。

**Architecture:** 沿用现有 `memories.status`、`version`、`memory_versions` 和 JSONL journal，不增加 schema。核心层在事务中推进版本并保存删除前状态元数据；journal replay 将 delete/restore 作为状态事件重放，因此重建后仍能得到 `deleted` 条目和可用关系。入口层只做参数校验并调用核心函数。

**Tech Stack:** Node.js >=22.5、ES modules、`node:sqlite` `DatabaseSync`、JSONL journal、Node test runner、现有 CLI/MCP/Web HTTP 入口。

---

## 文件与职责

- Modify: `lib/core.mjs` — 新增 `deleteMemory`/`restoreMemory`，统一状态过滤和事务/版本/journal 写入。
- Modify: `lib/journal.mjs` — 扩展 delete/restore replay，保存删除前状态与恢复关系；保持 dry-run/rebuild 兼容。
- Modify: `cli.mjs` — 导入核心函数并新增 `delete`、`restore-deleted` 命令与错误退出行为。
- Modify: `mcp.mjs` — 注册 `memory_delete`、`memory_restore`，运行时校验 id/note，并调用核心 API。
- Modify: `web.mjs` — 新增 `/api/delete`、`/api/restore`，让 `/api/memories` 允许显式 `status=deleted`。
- Create: `test/memory-delete-restore.test.mjs` — 临时 SQLite/journal 的核心、重建和入口契约测试。
- Modify: `README.md`, `README.en.md`, `docs/DETAIL.md`, `CHANGELOG.md` — 记录 CLI/MCP/Web 用法与软删除边界；不修改版本号。

### Task 1: 核心软删除的失败测试

**Files:**
- Create: `test/memory-delete-restore.test.mjs`
- Inspect/fixture: `lib/db.mjs`, `lib/core.mjs`

- [ ] **Step 1: 写测试 fixture 和 active 删除测试**

创建临时 `MEM_ROOT`/`MEM_JOURNAL`，动态导入 `openDb`, `remember`, `listMemories`, `recall`, `deleteMemory`。先写测试：创建 active preference，调用 `deleteMemory(db,id,{editor:'user',note:'误判'})`，断言返回 `status='deleted'`、`version=2`；默认 `listMemories` 和 `recall` 不包含 id，显式 `{status:'deleted'}` 能查到；`memory_versions` 有删除版本且 note 含删除前状态、操作者和备注；journal 最后一条为 `op:'status'` 或 `op:'delete'` 并包含 id/status/deleted_from。

- [ ] **Step 2: 运行单测确认正确失败**

Run:
```powershell
node --test test/memory-delete-restore.test.mjs
```
Expected: FAIL because `deleteMemory` is not exported/implemented and deleted filtering does not exist.

- [ ] **Step 3: 实现最小核心删除逻辑**

在 `lib/core.mjs` 导出：
```js
export function deleteMemory(db, id, { editor = 'user', note = '' } = {})
```
读取目标并拒绝不存在/重复 deleted；仅允许 pending/active/rejected/superseded。事务中保存 `deleted_from`, `superseded_by` 与目标版本，更新 `status='deleted'`, `version+1`，插入 `memory_versions`，提交后写包含 `op:'status'`, `status:'deleted'`, `version`, `deleted_from`, `deleted_superseded_by`, `editor`, `note` 的 journal。让 `listMemories` 默认只返回非 deleted（显式 status=deleted 仍可查），并确保 recall 的候选查询不引入 deleted。

- [ ] **Step 4: 运行单测确认通过**

Run the same command. Expected: PASS for active deletion/filter/version/journal assertions.

### Task 2: 替代关系、恢复和状态边界

**Files:**
- Modify: `test/memory-delete-restore.test.mjs`
- Modify: `lib/core.mjs`

- [ ] **Step 1: 写失败测试覆盖关系和恢复**

测试以下行为：
```js
const old = remember(db,{kind:'preference',text:'旧规则',status:'active'});
const next = remember(db,{kind:'preference',text:'新规则',status:'pending',supersedes:old.id});
confirmMemory(db,next.id);
const removed = deleteMemory(db,next.id,{note:'新规则错误'});
// old => active, superseded_by null; next => deleted
const restored = restoreMemory(db,next.id,{note:'撤销删除'});
// next => active only when old relation can be safely re-established; no duplicate activation
```
另测删除被后继替代的旧条目不会激活多个后继；重复删除和恢复非 deleted 必须抛出包含状态的错误；删除 pending/rejected 后恢复到原状态；原 superseded 关系目标已 deleted 时恢复安全降级为 pending。

- [ ] **Step 2: 运行测试确认失败**

Run:
```powershell
node --test test/memory-delete-restore.test.mjs
```
Expected: FAIL because `restoreMemory` and relation restoration do not exist.

- [ ] **Step 3: 实现事务化恢复和关系规则**

`deleteMemory` 在同一事务中：若目标 `supersedes_id` 对应旧行仍为 `superseded` 且 `superseded_by=target.id`，旧行恢复 active、推进 version、写快照；否则不改链。`restoreMemory` 只接受 deleted，读取最近删除事件/版本 note 的 `deleted_from` 与 `deleted_superseded_by`；缺失或非法状态降级 pending。若要恢复 superseded，要求后继仍存在且未 deleted，否则 pending。恢复推进版本、写版本快照，并在提交后写 `op:'status'`, `status:<restored>`, `restored_from:'deleted'` journal。

- [ ] **Step 4: 运行核心测试确认通过**

Run the same command. Expected: all core deletion/relation/restore cases PASS.

### Task 3: Journal replay/rebuild

**Files:**
- Modify: `test/memory-delete-restore.test.mjs`
- Modify: `lib/journal.mjs`
- Modify: `scripts/check-recovery-baseline.mjs` only if its assertions need deleted status coverage.

- [ ] **Step 1: 写失败重建测试**

在 journal 中写 `put`、delete status、restore status 序列；执行 `journal.rebuild(db)` 到空库和已有库，断言最终状态/版本/`superseded_by` 与当前库一致，deleted 行仍存在但 recall/list 默认隐藏；删除事件缺少 `deleted_from` 时 replay 仍安全保留为 deleted，恢复降级 pending，不生成幽灵行。

- [ ] **Step 2: 运行测试确认失败**

Run:
```powershell
node --test test/memory-delete-restore.test.mjs
```
Expected: FAIL because replay currently treats `op:'delete'` as `state.delete(id)` and status events do not restore deleted metadata.

- [ ] **Step 3: 实现 replay**

在 `readReplay` 中把 delete/status deleted 统一成状态更新而不是从 Map 删除；复制 `deleted_from`, `deleted_superseded_by`, `superseded_by`, `version` 等字段。对 restore 状态按 journal payload 更新 status/links；保持旧 journal `op:'delete'` 的兼容行为：若事件没有正文状态且目标不存在则计入 skipped，不制造无正文记忆。重建插入 deleted 行和唯一当前版本快照，并保留现有坏日志/备份/事务保护。

- [ ] **Step 4: 运行恢复测试和基线**

Run:
```powershell
node --test test/memory-delete-restore.test.mjs
node scripts/check-recovery-baseline.mjs
```
Expected: deletion replay tests PASS; empty/existing baseline reports `problems=[]`.

### Task 4: CLI 入口

**Files:**
- Modify: `test/memory-delete-restore.test.mjs`
- Modify: `cli.mjs`

- [ ] **Step 1: 写 CLI 失败测试**

使用临时 `MEM_ROOT`/`MEM_JOURNAL` 调用 `node cli.mjs delete <id> --note 误判`，断言 JSON 返回 `status:'deleted'`；调用 `restore-deleted <id>` 断言恢复；调用无效 id 断言非零退出和 stderr 包含 `not found`/`不存在`。不要用真实 `~/.dsh-memory`。

- [ ] **Step 2: 运行测试确认失败**

Expected: CLI 当前报未知命令或退出失败。

- [ ] **Step 3: 实现 CLI 命令**

从 `lib/core.mjs` 导入新函数；在 switch 添加：
```js
case 'delete': out(deleteMemory(db, Number(positional[0]), { note: flag('note','') })); break;
case 'restore-deleted': out(restoreMemory(db, Number(positional[0]), { note: flag('note','') })); break;
```
校验正整数 id，错误走现有顶层 catch/非零退出。更新命令帮助/README 示例。

- [ ] **Step 4: 运行 CLI 测试确认通过**

Run:
```powershell
node --test test/memory-delete-restore.test.mjs
```
Expected: CLI cases PASS.

### Task 5: MCP 入口

**Files:**
- Modify: `test/memory-delete-restore.test.mjs`
- Modify: `mcp.mjs`

- [ ] **Step 1: 写 MCP 契约测试**

通过 MCP stdio 发送 `tools/list`，断言存在 `memory_delete`/`memory_restore`，schema 要求正整数 id；发送 tools/call 到临时数据库，断言删除/恢复结果；id 非正整数返回 JSON-RPC invalid-params/error，不写数据库。

- [ ] **Step 2: 运行测试确认失败**

Expected: tools/list 缺少新工具，调用返回 unknown tool。

- [ ] **Step 3: 实现工具**

加入 imports、工具描述和 inputSchema；在 `callTool` 中校验 `Number.isSafeInteger(id) && id>0`、note 为字符串且不超过既有业务长度上限（本计划取 2000 字符），调用核心函数。保持 JSON-RPC 错误包装。

- [ ] **Step 4: 运行 MCP 测试确认通过**

Run the same test file. Expected: MCP list/call/invalid params PASS.

### Task 6: Web 入口

**Files:**
- Modify: `test/memory-delete-restore.test.mjs`
- Modify: `web.mjs`

- [ ] **Step 1: 写 Web 失败测试**

启动 Web 使用临时 `MEM_ROOT`/`MEM_DB`/固定随机端口，POST `/api/delete` 和 `/api/restore`，GET `/api/memories?status=deleted`；断言状态码、JSON status 和默认列表过滤。覆盖缺少/非法 id 返回 400，不触发 DB 写入。

- [ ] **Step 2: 运行测试确认失败**

Expected: `/api/delete`/`/api/restore` 当前返回 404。

- [ ] **Step 3: 实现路由**

在 `web.mjs` 导入核心函数；新增 POST 路由，读取 body、校验正整数 id 和 note 长度 2000；成功 200，业务错误 400；`/api/memories` 将 query status 传给 `listMemories`，默认 null 保持隐藏 deleted。

- [ ] **Step 4: 运行 Web 测试确认通过**

Run the same test file. Expected: Web cases PASS without starting a replacement user-facing server or accessing real data.

### Task 7: 文档与回归测试

**Files:**
- Modify: `README.md`, `README.en.md`, `docs/DETAIL.md`, `CHANGELOG.md`
- Modify: `test/memory-delete-restore.test.mjs`

- [ ] **Step 1: 写文档验证断言**

检查中文/英文 README、DETAIL 都包含 `memory_delete`、`memory_restore`、`deleted`/软删除边界和 CLI 命令；CHANGELOG 在当前未发布条目记录删除/恢复，不修改 package version。

- [ ] **Step 2: 运行完整验证**

Run:
```powershell
node --test (Get-ChildItem test/*.test.mjs).FullName
node --check index.js
node --check client.js
node --check cli.mjs
node --check mcp.mjs
node --check web.mjs
node scripts/check-recovery-baseline.mjs
git diff --check
```
Expected: all tests pass, all syntax checks exit 0, recovery baseline has `problems=[]`, diff check has no output.

- [ ] **Step 3: Review diff and commit**

确认不修改版本号、不包含真实数据库/凭据/`.tgz`，然后：
```powershell
git status --short
git diff --stat
git add lib/core.mjs lib/journal.mjs cli.mjs mcp.mjs web.mjs test/memory-delete-restore.test.mjs README.md README.en.md docs/DETAIL.md CHANGELOG.md
 git commit -m "Add reversible memory deletion"
```
不运行 `npm publish`，是否 push 到 GitHub 需用户另行明确授权。
