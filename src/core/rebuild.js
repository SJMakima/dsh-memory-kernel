/**
 * §9.5 从 Markdown 重建派生层。I2/I5：文件预检、异步嵌入都先跑完，
 * 再用一个同步事务替换派生表。失败回滚时原 entries、分片和召回索引仍是同一代。
 */
import { subjectKey } from '../pure/normalize.js';
import { tokenizeBigram } from '../pure/tokenize.js';
import { upsertEntryRow } from './entry.js';
import { dbTx, recreateVecTable } from '../storage/db.js';
import { clearVocab, lexiconFor } from './vocab.js';
import { markFtsOptimize } from '../storage/fts-stats.js';
import { mineCooccurrenceLinks, isValidLink } from './links.js';
import { scanRebuildSource } from './rebuild-source.js';
import { redactForgottenFacts } from './forget.js';

// 向量只按批次留在 JS 堆中。TEMP 属于本连接，异步等待模型时不持有正式索引的写事务。
async function stageVectors({ db, cfg, vec }, entries, progress) {
  const rows = entries.filter((e) => !e.cold);
  const size = cfg.embedding.batchSize;
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('rebuild: embedding.batchSize 必须是正整数');
  const put = db.prepare('INSERT INTO temp.rebuild_vectors(id, embedding) VALUES (?, ?)');
  progress('vec', 0, rows.length);
  let count = 0;
  for (let i = 0; i < rows.length; i += size) {
    const batch = rows.slice(i, i + size);
    const vectors = await vec.embedTexts(batch.map((e) => `${e.text} ${e.topic_tags.join(' ')}`));
    dbTx(db, () => {
      for (const [j, e] of batch.entries()) {
        const v = vectors[j];
        if (!v) continue;   // 不可用的向量留 pending，给后续补嵌
        put.run(e.id, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
        count++;
      }
    });
    progress('vec', i + batch.length, rows.length);
  }
  return count;
}

function rebuildLinks(db, now) {
  // declaration 与共现边可重算，认知对象的来源边由 cognitive 自己维护。
  db.exec("DELETE FROM entry_links WHERE source IN ('extract', 'dream')");
  const rows = db.prepare('SELECT id, evidence_links, recorded_at FROM entries').all();
  const ids = new Set(rows.map((r) => r.id));
  const ins = db.prepare(`INSERT OR IGNORE INTO entry_links(entry_id, linked_id, type, source, created_at)
                          VALUES (?, ?, ?, 'extract', ?)`);
  let extractEntries = 0;
  for (const r of rows) {
    const links = JSON.parse(r.evidence_links ?? '[]');
    if (!Array.isArray(links) || !links.length) continue;
    extractEntries++;
    for (const l of links) {
      if (isValidLink(l) && l.entry_id !== r.id && ids.has(l.entry_id)) {
        ins.run(r.id, l.entry_id, l.type, r.recorded_at);
      }
    }
  }
  db.exec(`DELETE FROM entry_links WHERE source = 'cognitive' AND type = 'derived-from'
    AND linked_id NOT IN (SELECT id FROM entries) AND linked_id NOT IN (SELECT id FROM derived_objects)`);
  const cooccur = mineCooccurrenceLinks(db, { now });
  return { extractEntries, coexistPairs: cooccur.pairs, coexistEdges: cooccur.edges };
}

function installSnapshot({ db, vec, vecInfo, cfg }, source, { clean, progress, resetDim, started }) {
  const { attributeKey } = lexiconFor(cfg);
  const { parsedFiles, entries, tombstoned } = source;
  if (clean) {
    db.exec('DELETE FROM entry_triples; DELETE FROM entries; DELETE FROM vec_shards');
    if (resetDim || (vec.enabled && vecInfo.hasRescoreTable)) {
      recreateVecTable(db, { dim: vec.dim });
    } else if (vecInfo.enabled && !vecInfo.dimMismatch) {
      vec.clearStorage();
    }
  } else {
    // 增量路径也必须执行墓碑，不允许旧行留在查询结果中。
    const del = db.prepare('DELETE FROM entries WHERE id = ?');
    const delTriples = db.prepare('DELETE FROM entry_triples WHERE entry_id = ?');
    for (const id of tombstoned) {
      vec.remove(id);
      delTriples.run(id);
      del.run(id);
    }
  }
  db.exec('DELETE FROM files; DELETE FROM entries_fts; DELETE FROM entries_fts_cold');
  const fileRow = db.prepare(`INSERT INTO files(path, domain_id, date, part_no, sha256, last_synced)
                              VALUES (?, ?, ?, ?, ?, ?)`);
  for (const f of parsedFiles) fileRow.run(f.path, f.domainId, f.info.date, f.info.part, f.sha, started);

  const delTriple = db.prepare('DELETE FROM entry_triples WHERE entry_id = ?');
  const triple = db.prepare(`INSERT INTO entry_triples(entry_id, seq, domain_id, subject_key, attribute, value)
                             VALUES (?, ?, ?, ?, ?, ?)`);
  const vector = vec.enabled && db.prepare('SELECT embedding FROM temp.rebuild_vectors WHERE id = ?');
  const counts = new Map();
  for (const [i, e] of entries.entries()) {
    progress('entries', i + 1, entries.length);
    const blob = vector && !e.cold && vector.get(e.id)?.embedding;
    e.embedding_pending = !e.cold && !blob;
    upsertEntryRow(db, e);
    if (!clean) delTriple.run(e.id);
    e.triples.forEach((t, j) => {
      triple.run(e.id, j, e.domain_id, subjectKey(t.subject), attributeKey(t.attribute), t.value);
    });
    if (!clean && !blob) vec.remove(e.id, e.domain_id);
    if (blob) {
      const v = new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
      vec.upsert(e, v);
      counts.set(e.domain_id, (counts.get(e.domain_id) ?? 0) + 1);
    }
  }
  progress('fts', 0, entries.length);
  const hot = db.prepare('INSERT INTO entries_fts(tokens, entry_id, domain_id) VALUES (?, ?, ?)');
  const cold = db.prepare('INSERT INTO entries_fts_cold(tokens, entry_id, domain_id) VALUES (?, ?, ?)');
  const indexRows = clean ? entries : db.prepare('SELECT id, domain_id, text, topic_tags, cold FROM entries').all();
  for (const e of indexRows) {
    const tags = clean ? e.topic_tags : JSON.parse(e.topic_tags);
    (e.cold ? cold : hot).run(tokenizeBigram(`${e.text} ${tags.join(' ')}`), e.id, e.domain_id);
  }
  if (vec.enabled && vecInfo.canPartition) {
    db.exec('DELETE FROM vec_shards');
    db.prepare(`INSERT INTO vec_shards(domain_id, vector_count, updated_at)
                SELECT domain_id, COUNT(*), ? FROM entries_vec GROUP BY domain_id`).run(started);
  } else if (vec.enabled) {
    const shard = db.prepare('INSERT OR REPLACE INTO vec_shards(domain_id, vector_count, updated_at) VALUES (?, ?, ?)');
    for (const [id, count] of counts) shard.run(id, count, started);
  }
  if (resetDim) {
    db.prepare('UPDATE model_meta SET model_id = ?, dim = ?, created_at = ? WHERE id = 1')
      .run(cfg.embedding.model, vec.dim, started);
  }
  redactForgottenFacts(db, tombstoned);
  return rebuildLinks(db, started);
}

export async function rebuildAll(ctx, { clean = true, onProgress } = {}) {
  const { db, vec, vecInfo, audit } = ctx;
  const started = Date.now();
  const progress = (phase, done = 0, total = 0) => {
    try { onProgress?.({ phase, done, total }); } catch { /* 进度回调不影响重建 */ }
  };
  const source = await scanRebuildSource(ctx, progress);
  const { parsedFiles, entries, tombstoneHits, tombstoned, tombstoneCorrupt, legacyAccess, unknown } = source;
  const resetDim = clean && vec.enabled && vecInfo.dimMismatch;
  let embedded = 0;
  let links;
  if (vec.enabled) db.exec('CREATE TEMP TABLE rebuild_vectors(id TEXT PRIMARY KEY, embedding BLOB NOT NULL) WITHOUT ROWID');
  try {
    if (vec.enabled) embedded = await stageVectors(ctx, entries, progress);
    vec.resetIndex('rebuild');
    links = dbTx(db, () => installSnapshot(ctx, source, { clean, progress, resetDim, started }));
    if (resetDim) vecInfo.dimMismatch = false;
    if (clean && vec.enabled && vecInfo.hasRescoreTable) {
      vecInfo.hasRescoreTable = false;
      void audit.write('vec-table', { event: 'rescore-clause-dropped' });
    }
  } finally {
    if (vec.enabled) db.exec('DROP TABLE IF EXISTS temp.rebuild_vectors');
  }
  progress('finalize');
  clearVocab(db);
  markFtsOptimize();
  void audit.write('rebuild-links', links);
  if (tombstoneHits.length) void audit.write('rebuild-tombstoned', { files: tombstoneHits, total: tombstoned.size });
  if (tombstoneCorrupt.length) void audit.write('rebuild-tombstone-corrupt', { count: tombstoneCorrupt.length, items: tombstoneCorrupt });
  return {
    files: parsedFiles.length,
    entries: entries.length,
    embedded,
    tombstoned: tombstoneHits.reduce((a, b) => a + b.skipped, 0),
    tombstoneCorrupt, legacyAccess, ignoredFiles: unknown.length,
    elapsedMs: Date.now() - started,
  };
}

