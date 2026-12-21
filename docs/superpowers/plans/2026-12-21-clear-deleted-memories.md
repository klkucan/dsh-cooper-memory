# 清空已删除记忆实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在 Web 界面提供“清空已删除记忆”按钮，永久删除所有 `deleted` 状态的记忆及其版本记录，并刷新列表。

**Architecture:** 在 `lib/core.mjs` 增加事务化核心函数 `purgeDeletedMemories(db)`；Web 层增加 POST `/api/purge-deleted` 路由和仅在已删除视图显示的按钮。操作只允许清理 `deleted` 状态，返回清理数量，前端使用原生弹窗确认并在成功后刷新已删除列表。

**Tech Stack:** Node.js ESM、内置 `node:sqlite`、Node test runner、现有 Web HTTP 服务。

**Spec:** 本文档即为已批准的清空已删除记忆设计。

## Global Constraints

- 仅永久删除 `status='deleted'` 的记忆；其他状态不得受影响。
- 同一事务内删除 `memory_versions` 和 `memories`，失败时回滚。
- 不修改 package 版本号，不执行 npm 发布。
- 保持现有软删除/恢复行为兼容。

## Review Focus

- 空列表清理返回 0，不报错（核心与 Web 测试覆盖）。
- 混合状态库只清理 deleted，active/pending/rejected/superseded 保留（核心测试覆盖）。
- 版本记录不会残留（核心测试覆盖）。
- 非 POST 或非法请求得到明确 4xx（Web 测试覆盖）。
- 清理成功后 UI 刷新已删除列表并显示数量（Web HTML/路由测试覆盖）。

---

### Task 1: 核心永久清理

**Files:**
- Modify: `lib/core.mjs`
- Test: `test/memory-delete-restore.test.mjs`

**Interfaces:**
- Produces: `purgeDeletedMemories(db) -> { deleted: number }`，只删除 `memories.status='deleted'` 的行及其 `memory_versions`。

- [ ] **Step 1: Write the failing test**
  新增测试：创建 active 与 deleted 记忆，为 deleted 写入多个版本，调用 `purgeDeletedMemories(db)`，断言返回数量为 1、deleted 记忆和其版本均不存在、active 记忆仍存在；再调用一次断言返回 0。
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/memory-delete-restore.test.mjs`
  Expected: FAIL because `purgeDeletedMemories` is not exported.
- [ ] **Step 3: Implement `purgeDeletedMemories(db) -> { deleted: number }` in `lib/core.mjs`**
  Use `BEGIN IMMEDIATE`; query deleted IDs; delete matching `memory_versions`, then `memories`; commit and return count; rollback and rethrow on failure. Do not journal purged rows because their identities no longer exist.
- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test test/memory-delete-restore.test.mjs`
  Expected: PASS.

### Task 2: Web API and button

**Files:**
- Modify: `web.mjs`
- Test: `test/memory-delete-web.test.mjs`

**Interfaces:**
- Consumes: `purgeDeletedMemories(db)` from Task 1.
- Produces: POST `/api/purge-deleted` returning `{ deleted: number }`; HTML button `清空已删除记忆` and client function `purgeDeleted()`.

- [ ] **Step 1: Write the failing test**
  Add a test that creates two deleted fixtures, POSTs `/api/purge-deleted`, asserts HTTP 200 and `deleted===2`, then GETs `/api/memories?status=deleted` and asserts empty; also asserts the page contains the button/function and a non-POST request returns 404 or 405.
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/memory-delete-web.test.mjs`
  Expected: FAIL because the route/button does not exist.
- [ ] **Step 3: Implement the route and UI**
  Add the import and route with JSON body validation consistent with existing routes. Add the button beside “已删除记忆”; `purgeDeleted()` confirms, POSTs the route, alerts the count, and awaits `loadMemories('deleted')`. Keep the button visible as a clear destructive action; confirmation is required because the operation is irreversible.
- [ ] **Step 4: Run focused tests**
  Run: `node --check web.mjs` and `node --test test/memory-delete-web.test.mjs`.
  Expected: all tests pass.

### Task 3: Full verification and profile synchronization

**Files:**
- Modify: current profile copy `C:\Users\huaca\.dsh\profiles\desktop\node_modules\dsh-cooper-memory\web.mjs` (runtime sync only; not repository source).

- [ ] **Step 1: Run all deletion tests**
  Run: `node --test test/memory-delete-*.test.mjs`.
  Expected: all tests pass with zero failures.
- [ ] **Step 2: Sync the final `web.mjs` to the active DSH profile and reload the bundle**
  Copy the repository file to the profile copy, then disable/enable `dsh-cooper-memory` using the plugin manager.
- [ ] **Step 3: Verify runtime HTML**
  GET `http://127.0.0.1:17890/` and assert it contains `清空已删除记忆` and `purgeDeleted`; verify POST route returns the expected count using only test deleted records if needed.
