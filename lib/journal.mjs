// lib/journal.mjs —— 记忆事件的只增日志（JSONL）
//
// 借鉴 dsh-prime-memory 的"双写"：SQLite 是检索用的派生视图，JSONL 是事实源。
// 区别在于**范围**：只有记忆是不可再生的（文档/分块能从源文件重建），
// 所以日志只记记忆的增删改，重建也只重放记忆。
//
// 每条一行 JSON，最后一个事件胜出（last-write-wins）。

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, nowIso } from './db.mjs';

export const JOURNAL_NAME = 'memories.journal.jsonl';

export function journalPath() {
  return process.env.MEM_JOURNAL || path.join(ROOT, JOURNAL_NAME);
}

export function journalEnabled() {
  return process.env.MEM_JOURNAL_OFF !== '1';
}

/** 追加一条事件；失败只告警，绝不阻塞主流程（对齐"降级不阻塞宿主"） */
export function append(ev) {
  if (!journalEnabled()) return;
  try {
    const p = journalPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, JSON.stringify({ t: nowIso(), ...ev }) + '\n', 'utf8');
  } catch (e) {
    if (process.env.MEM_DEBUG) process.stderr.write('[journal] append failed: ' + e.message + '\n');
  }
}

export function stats() {
  const p = journalPath();
  if (!fs.existsSync(p)) return { path: p, exists: false, events: 0, bytes: 0 };
  const st = fs.statSync(p);
  let events = 0;
  try {
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(1 << 20);
    let pos = 0;
    let n;
    // 仅用于统计，按块读、数换行
    while ((n = fs.readSync(fd, buf, 0, buf.length, pos)) > 0) {
      for (let i = 0; i < n; i++) if (buf[i] === 10) events++;
      pos += n;
    }
    fs.closeSync(fd);
  } catch { /* ignore */ }
  return { path: p, exists: true, events, bytes: st.size };
}

function readReplay(p, dryRun) {
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  const state = new Map();
  const parseErrors = [];
  let skipped = 0;
  let events = 0;

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    events++;
    let ev;
    try { ev = JSON.parse(lines[i]); } catch { parseErrors.push(i + 1); continue; }
    if (!ev || !Number.isSafeInteger(ev.id) || ev.id <= 0 || !['put','status','edit','delete'].includes(ev.op)) {
      parseErrors.push(i + 1); continue;
    }
    if (ev.op === 'put' && (!['profile', 'preference', 'fact', 'todo', 'interest'].includes(ev.kind)
      || typeof ev.text !== 'string' || !ev.text.trim()
      || !['pending', 'active'].includes(ev.status ?? 'pending'))) {
      parseErrors.push(i + 1); continue;
    }
    if (ev.op === 'status' && !['pending', 'active', 'rejected', 'superseded', 'deleted'].includes(ev.status)) {
      parseErrors.push(i + 1); continue;
    }
    const id = ev.id;
    const cur = state.get(id) || {};
    if (ev.op === 'put') {
      state.set(id, {
        id,
        kind: ev.kind, subject: ev.subject || '', text: ev.text,
        status: ev.status || 'pending', confidence: ev.confidence ?? 0.6,
        source: ev.source || '', tags: ev.tags || '',
        created_at: ev.created_at || ev.t, confirmed_at: ev.confirmed_at ?? null,
        supersedes_id: ev.supersedes_id ?? null,
        superseded_by: ev.superseded_by ?? null,
        detail: ev.detail ?? null,
        version: ev.version ?? 1,
      });
    } else if (ev.op === 'status') {
      // 目标不存在（日志截断/手工编辑遗留）时跳过：否则会造出没有正文的"幽灵条目"，
      // 重建时会以 undefined 绑定 SQL 参数直接失败。
      if (!state.has(id)) { skipped += 1; continue; }
      state.set(id, {
        ...cur,
        status: ev.status,
        ...('confirmed_at' in ev ? { confirmed_at: ev.confirmed_at ?? null } : {}),
      });
      // 字段存在（哪怕值是 null）表示"这次要改"，缺字段表示"保持原值"
      if ('superseded_by' in ev) state.set(id, { ...state.get(id), superseded_by: ev.superseded_by ?? null });
      if (ev.status === 'deleted') {
        state.set(id, { ...state.get(id), deleted_from: ev.deleted_from ?? cur.status, deleted_superseded_by: ev.deleted_superseded_by ?? cur.superseded_by ?? null, deleted_at: ev.t || null });
      }
      // 状态变化常伴随版本推进（拒绝会新增一版），必须一起重放
      if (ev.version != null) state.set(id, { ...state.get(id), version: ev.version });
      // 自动转正会追加标签，标签丢了就没法按标签审计或撤销
      if (ev.tags != null) state.set(id, { ...state.get(id), tags: ev.tags });
    } else if (ev.op === 'edit') {
      if (!state.has(id)) { skipped += 1; continue; }
      state.set(id, {
        ...cur,
        text: ev.text ?? cur.text,
        version: ev.version ?? cur.version,
        // 编辑会把 pending 提升为 active，这个状态变化必须一起重放，否则恢复后没法参与召回
        ...(ev.status ? { status: ev.status } : {}),
        ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
      });
    } else if (ev.op === 'delete') {
      // 兼容旧格式：delete 事件不再从状态 Map 物理移除；已有正文安全标记为 deleted。
      // 若目标不存在且事件没有正文，跳过，避免重建制造幽灵记忆。
      if (!state.has(id)) {
        if (ev.text == null) { skipped += 1; continue; }
        state.set(id, {
          id, kind: ev.kind, subject: ev.subject || '', text: ev.text,
          status: 'deleted', confidence: ev.confidence ?? 0.6,
          source: ev.source || '', tags: ev.tags || '', created_at: ev.created_at || ev.t,
          confirmed_at: ev.confirmed_at ?? null, supersedes_id: ev.supersedes_id ?? null,
          superseded_by: ev.superseded_by ?? null, detail: ev.detail ?? null, version: ev.version ?? 1,
        });
      } else {
        state.set(id, { ...cur, status: 'deleted', version: ev.version ?? cur.version,
          deleted_from: ev.deleted_from ?? cur.status, deleted_superseded_by: ev.deleted_superseded_by ?? cur.superseded_by ?? null });
      }
    }
  }

  return { state, out: { path: p, events, parseErrors: parseErrors.slice(0, 5), memories: state.size, skipped, dryRun } };
}

// 调用方持有 BEGIN IMMEDIATE；第二个连接只能看见本次替换前已提交的数据（含 WAL）。
function backupBeforeRebuild(db) {
  const file = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (!file) throw new Error('非空内存库无法建立持久备份，已停止重建');
  const parent = path.join(path.dirname(file), 'rebuild-backups');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const backupPath = path.join(fs.mkdtempSync(path.join(parent, 'rebuild-')), 'before.sqlite');
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    reader.prepare('VACUUM main INTO ?').run(backupPath);
  } catch (cause) {
    throw new Error(`备份未完成：${backupPath}；${cause.message}`, { cause });
  } finally {
    reader.close();
  }
  return backupPath;
}

/** 仅重建记忆和版本快照；非空目标先备份整个库。 */
export function rebuild(db, { dryRun = false } = {}) {
  const p = journalPath();
  if (!fs.existsSync(p)) return { error: '日志不存在', path: p };
  if (dryRun) return readReplay(p, true).out;

  const fk = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
  let inTransaction = false;
  let backupPath;
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    const { state, out } = readReplay(p, false);
    if (out.parseErrors.length) throw new Error(`日志无法解析（行 ${out.parseErrors.join(', ')}），未重建`);
    const { populated } = db.prepare('SELECT EXISTS(SELECT 1 FROM memories) OR EXISTS(SELECT 1 FROM memory_versions) AS populated').get();
    if (populated) {
      if (out.events === 0 || out.skipped) throw new Error('日志为空或缺少初始记忆事件，拒绝覆盖已有记忆库');
      backupPath = backupBeforeRebuild(db);
    }
    db.exec('DELETE FROM memory_versions; DELETE FROM memories');
    const ins = db.prepare(`INSERT INTO memories(id,kind,subject,text,status,confidence,source,tags,created_at,confirmed_at,supersedes_id,detail,version,superseded_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const insVer = db.prepare('INSERT INTO memory_versions(memory_id,version,text,editor,note,created_at) VALUES(?,?,?,?,?,?)');
    const ordered = [...state.values()].sort((a, b) => a.id - b.id);
    for (const m of ordered) {
      ins.run(m.id, m.kind, m.subject, m.text, m.status, m.confidence, m.source, m.tags,
        m.created_at, m.confirmed_at, m.supersedes_id, m.detail, m.version ?? 1, m.superseded_by ?? null);
    }
    // 记忆版本（编辑历史）不在日志里，重建后只补一条当前版本，保证版本链可用
    for (const m of ordered) {
      const note = m.status === 'deleted'
        ? `from journal;deleted_from=${m.deleted_from ?? 'pending'};deleted_superseded_by=${m.deleted_superseded_by ?? ''}`
        : 'from journal';
      insVer.run(m.id, m.version ?? 1, m.text, 'rebuild', note, m.created_at);
    }
    if (db.prepare('PRAGMA foreign_key_check(memories)').get()) throw new Error('日志包含无效的记忆引用，已取消重建');
    db.exec('COMMIT');
    inTransaction = false;
    return { ...out, rebuilt: state.size, ...(backupPath && { backupPath }) };
  } catch (e) {
    let failure = e;
    if (inTransaction) {
      try { db.exec('ROLLBACK'); } catch (rollbackError) {
        // SQLite 有时已自动回滚（如 RAISE(ROLLBACK)）；保留最初的失败原因。
        if (!/no transaction is active/i.test(rollbackError.message)) {
          failure = new AggregateError([e, rollbackError], `${e.message}；回滚失败：${rollbackError.message}`);
        }
      }
    }
    if (backupPath) {
      throw Object.assign(new Error(`${failure.message}；重建前备份：${backupPath}`, { cause: failure }), { backupPath });
    }
    throw failure;
  } finally {
    if (fk) db.exec('PRAGMA foreign_keys = ON');
  }
}