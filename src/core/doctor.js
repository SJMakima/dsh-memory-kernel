/**
 * 离线预检。不启动内核、模型或写者锁，不创建目录和索引。
 * 复用 rebuild 的读取逻辑。报告只有计数和处理建议，不输出正文、会话、ID 或提示词。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3';
import { normalizePath } from '../pure/paths.js';
import { tokenizeBigram } from '../pure/tokenize.js';
import { scanRebuildSource } from './rebuild-source.js';

async function exists(file) {
  try { await fs.access(file); return true; }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}

function matchesSource(row, entry) {
  try {
    const ref = JSON.parse(row.source_ref);
    const prov = JSON.parse(row.provenance);
    return ref.adapter_id === entry.source_ref.adapter_id && ref.locator === entry.source_ref.locator
      && prov.session_id === entry.provenance.session_id
      && (prov.source_content_hash ?? '') === entry.provenance.source_content_hash
      && isDeepStrictEqual(prov.message_ids ?? [], entry.provenance.message_ids)
      && isDeepStrictEqual(prov.confirm, entry.provenance.confirm)
      && isDeepStrictEqual(JSON.parse(row.evidence_links), entry.evidence_links);
  } catch { return false; }
}

export async function inspectStorage(root) {
  const report = { ok: false, indexPresent: false, writerLockPresent: false, issues: [], warnings: [] };
  const issue = (code, count, hint) => { if (count) report.issues.push({ code, count, hint }); };
  const warn = (code, count, hint) => { if (count) report.warnings.push({ code, count, hint }); };
  let db;
  let phase = 'directory';
  try {
    root = path.resolve(root);
    if (!(await fs.stat(root)).isDirectory()) throw new Error('not a directory');
    const dbPath = path.join(root, 'index.db');
    report.indexPresent = await exists(dbPath);
    report.writerLockPresent = await exists(path.join(root, 'writer.lock'));
    warn('writer-lock', Number(report.writerLockPresent), '存在写锁，运行中的写入可能造成瞬时差异。请在写者空闲时复核。');
    phase = 'index';
    if (report.indexPresent) {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      db.pragma('query_only = ON');
      db.exec('BEGIN');
      if (db.pragma('quick_check(1)', { simple: true }) !== 'ok') throw new Error('quick_check failed');
    }
    phase = 'source';
    const source = await scanRebuildSource({ db, cfg: { storage: { root } } });
    const { parsedFiles, entries, tombstoned, tombstoneCorrupt, tombstoneHits, legacyAccess, unknown } = source;
    report.source = {
      files: parsedFiles.length, entries: entries.length, cold: entries.filter((e) => e.cold).length,
      tombstones: tombstoned.size, skipped: tombstoneHits.reduce((n, hit) => n + hit.skipped, 0),
      legacyAccess,
    };
    warn('unmanaged', unknown.length, '存在未解析的文件，检查文件名和条目标题。');
    warn('tombstone-recovered', tombstoneCorrupt.length, '有损坏的遗忘记录，已按文件名识别，请检查原始备份。');
    warn('forgotten-in-files', report.source.skipped, '仍有已遗忘的 Markdown 块，重建会排除，请保留 .tombstones。');
    warn('legacy-index', legacyAccess.preserved, '旧格式的可见性仍依赖当前索引，请一并备份 index.db。');
    warn('legacy-defaults', legacyAccess.defaulted, '旧权限无法恢复。缺少敏感级别时重建会限制在来源会话，建议先核对备份。');
    if (!db) {
      issue('missing-index', 1, '未找到 index.db。核对资料目录和旧权限，再用原配置初始化。');
      return report;
    }
    phase = 'compare';
    const files = new Map(db.prepare('SELECT path, sha256 FROM files').all().map((f) => [normalizePath(f.path), f.sha256]));
    let changed = 0;
    for (const f of parsedFiles) {
      const key = normalizePath(f.path);
      if (files.get(key) !== f.sha) changed++;
      files.delete(key);
    }
    issue('file-drift', changed + files.size, '文件增删或校验值变化，核实 Markdown 是否完整。');

    const rows = new Map(db.prepare(`SELECT id, domain_id, entry_type, text, topic_tags, triples, sensitivity, identity_scope,
      source_ref, provenance, evidence_links, signature, signature_key_id,
      shareable, archived_topic, superseded_by, cold FROM entries`).all().map((e) => [e.id, e]));
    report.index = { entries: rows.size };
    let mismatch = 0;
    for (const e of entries) {
      const r = rows.get(e.id);
      if (!r || r.domain_id !== e.domain_id || r.text !== e.text || Boolean(r.cold) !== e.cold
        || r.entry_type !== e.entry_type || !matchesSource(r, e)
        || r.signature !== (e.signature ?? null) || r.signature_key_id !== (e.signature_key_id ?? null)
        || r.topic_tags !== JSON.stringify(e.topic_tags) || r.triples !== JSON.stringify(e.triples)
        || r.sensitivity !== e.sensitivity || r.identity_scope !== e.identity_scope
        || Boolean(r.shareable) !== e.shareable || Boolean(r.archived_topic) !== e.archived_topic
        || r.superseded_by !== e.superseded_by) mismatch++;
      rows.delete(e.id);
    }
    issue('entry-drift', mismatch + rows.size, '记忆内容、来源或可见性与索引不一致，请先核实来源和权限。');

    const expected = new Map(entries.map((e) => [e.id, e]));
    let ftsDrift = 0;
    for (const [table, cold] of [['entries_fts', false], ['entries_fts_cold', true]]) {
      for (const r of db.prepare(`SELECT entry_id, domain_id, tokens FROM ${table}`).iterate()) {
        const e = expected.get(r.entry_id);
        if (!e || e.domain_id !== r.domain_id || e.cold !== cold
          || r.tokens !== tokenizeBigram(`${e.text} ${e.topic_tags.join(' ')}`)) ftsDrift++;
        expected.delete(r.entry_id);
      }
    }
    issue('fts-drift', ftsDrift + expected.size, '全文索引缺行、重复或分桶有误，确认来源无误后再重建。');
    const broken = db.prepare(`SELECT COUNT(*) n FROM entry_links l WHERE source IN ('extract', 'dream')
      AND (NOT EXISTS (SELECT 1 FROM entries WHERE id = l.entry_id)
        OR NOT EXISTS (SELECT 1 FROM entries WHERE id = l.linked_id))`).get().n;
    issue('dangling-links', broken, '存在来源已消失的关系，核实遗漏或遗忘记录。');
    report.ok = report.issues.length === 0;
  } catch (err) {
    const hints = {
      directory: '目录不存在或不可读。请核对 --root。',
      index: '索引打不开或 SQLite 自检异常，请先保留原库再排查。',
      source: '来源读取失败、记忆块不完整或 ID 重复。请核对 Markdown，暂勿重建。',
      compare: '索引表结构不完整或读取失败，请核对数据库版本。',
    };
    if (err.message?.startsWith('tombstone ')) {
      issue('tombstone-invalid', 1, '遗忘记录存在无法识别的 ID 或冲突。请检查 .tombstones，暂勿重建。');
    } else issue(phase + '-invalid', 1, hints[phase]);
  } finally {
    db?.close();
  }
  return report;
}
