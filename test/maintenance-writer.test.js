import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { candidate, sandbox } from '../fixtures/maintenance.js';
import { createHashEmbedder } from '../src/adapters/hash-embedder.js';
import { withFileLock } from '../src/storage/lock.js';

const total = (k) => k.db.prepare('SELECT total_changes() AS n').get().n;

test('I6：旁路打开、预热、检索和检查失效对象均不改库，持锁者仍可写', async (t) => {
  const { k, open } = await sandbox(t, { singleWriter: true });
  await k.remember(candidate('检索只读旁路的有效记录'));
  const reader = await open({ singleWriter: 'shared' });
  await reader.whenEmbeddingReady();
  const result = await reader.memory.search({ sessionId: 'demo:a', query: '检索只读旁路' });
  assert.equal(result.entries.length, 1);
  assert.equal(total(reader), 0);
  assert.equal(reader.db.readonly, true);
  assert.throws(() => reader.db.exec('UPDATE entries SET cold = 1'), /readonly/i);
  assert.equal(k.db.prepare('SELECT COUNT(*) AS n FROM retrieval_log').get().n, 0);
  assert.equal(k.db.prepare('SELECT COUNT(*) AS n FROM activation_events').get().n, 0);
  assert.equal((await k.remember(candidate('持锁写入实例继续正常工作'))).status, 'written');
  assert.equal((await reader.search({ sessionId: 'demo:b', query: '持锁写入' })).entries.length, 2);
});

test('I6：分组与平铺的所有写通道受同一只读约束，不能先改 Markdown', async (t) => {
  const { k, open } = await sandbox(t, { singleWriter: true });
  const { entry, path: file } = await k.remember(candidate('旁路永远不能删除的原文'));
  const md = await fs.readFile(file, 'utf8');
  const r = await open({ singleWriter: 'shared' });
  const input = { sessionId: 'demo:a', messages: [{ role: 'user', content: '一段对话' }], notes: ['想法'], emotion: 'joy' };
  for (const action of [
    () => r.lifecycle.forget(entry.id, { confirmId: entry.id }),
    () => r.forget(entry.id, { confirmId: entry.id }),
    () => r.lifecycle.dream(), () => r.lifecycle.rebuild(),
    () => r.lifecycle.backfillVectors(), () => r.drainPending(),
    () => r.memory.extract(input), () => r.memory.remember(candidate('旁路禁止落盘的条目')),
    () => r.memory.appendTranscript(input), () => r.appendInner(input), () => r.memory.appendEmotionSelf(input),
    () => r.memory.cognitive.rebuild(), () => r.memory.cognitive.rebuildFromScratch(),
    () => r.health.resolveIdentityFork({}), () => r.memory.write.confirmApprove('none'),
    () => r.write.writeMarkdownAtomic({ ...entry, text: '新内容' }, file),
    () => r.inner.append(input), () => r.emotions.prune(Date.now()),
    () => r.memory.diary.rebuildFromMd('demo'), () => r.transcript.backfillVectors(),
  ]) await assert.rejects(async () => action(), /只读旁路/, String(action));
  assert.equal(await fs.readFile(file, 'utf8'), md);
  assert.equal((await r.tombstonedIds()).size, 0);
});

test('I6：旁路嵌入维度不同只能降级，不能自动重建写者的索引', async (t) => {
  const { k, open } = await sandbox(t, { singleWriter: true });
  await k.remember(candidate('维度不一致仍然能全文检索'));
  const r = await open({ singleWriter: 'shared', embedder: createHashEmbedder(64) });
  assert.equal(r.vec.enabled, false);
  assert.equal((await r.search({ sessionId: 'demo:a', query: '全文检索' })).entries.length, 1);
  assert.equal(k.db.prepare('SELECT dim FROM model_meta').get().dim, 32);
  if (k.vec.enabled) assert.equal(k.db.prepare('SELECT length(embedding) AS n FROM entries_vec').get().n, 128);
  else assert.equal(k.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'entries_vec'").get(), undefined);
});

test('I10：并发 close 等同一次关闭，资源收完前一直持有 writer.lock', async (t) => {
  const embedder = createHashEmbedder(32);
  const closing = Promise.withResolvers();
  embedder.close = () => closing.promise;
  const { k, root } = await sandbox(t, { singleWriter: true, embedder });
  const first = k.close();
  const second = k.lifecycle.close();
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(k.writerLock?.acquired);
    await fs.access(path.join(root, 'writer.lock'));
  } finally {
    closing.resolve();
    await Promise.all([first, second]);
  }
  await assert.rejects(fs.access(path.join(root, 'writer.lock')), { code: 'ENOENT' });
});

test('I5/I8：重建先等已获准写入，窗口内新写入在落盘前被拒绝', async (t) => {
  const slow = Promise.withResolvers();
  const { k } = await sandbox(t);
  const file = await k.files.markdownPath({ domain_id: 'demo', recorded_at: Date.now() });
  const held = withFileLock(file, () => slow.promise);
  const first = k.remember(candidate('重建前已经获准的写入'));
  const rebuilding = k.rebuild();
  try {
    assert.throws(() => k.memory.write.confirmReject('pending'), /rebuild/);
    assert.throws(() => k.lifecycle.dream(), /rebuild/);
  } finally { slow.resolve(); }
  const [{ entry }, report] = await Promise.all([first, rebuilding, held]);
  assert.equal(report.entries, 1);
  assert.equal(k.db.prepare('SELECT id FROM entries').get().id, entry.id);
  assert.equal(k.db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 1);
});
