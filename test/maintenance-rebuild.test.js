import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { candidate, sandbox } from '../fixtures/maintenance.js';
import { defineDomain } from '../src/adapters/local-archive.js';
import { createHashEmbedder } from '../src/adapters/hash-embedder.js';
import { mineCooccurrenceLinks } from '../src/core/links.js';
import { parseMarkdownFile } from '../src/storage/md.js';
import { domainIdOfPath, isColdPath, parsePartPath, partFileName } from '../src/pure/paths.js';

test('首写拒绝会破坏重建的类型、来源和权限，合法多行正文签名能往返', async (t) => {
  const { k } = await sandbox(t, { domains: [defineDomain({ id: 'demo', requireSignature: true })] });
  const text = '私密笔记正文\r\n第二行内容   \r\n';
  for (const fields of [
    { sensitivity: 'unknown' }, { shareable: 'false' }, { topicTags: ['偏好', 3] },
    { observedAt: Number.NaN }, { entryType: 'fact\n## bad' },
    { sourceRef: { adapter_id: 'demo\n## bad', locator: 'manual' } },
  ]) await assert.rejects(k.remember(candidate(text, fields)), /记忆写入失败/);
  assert.equal(k.db.prepare('SELECT count(*) n FROM quotas').get().n, 0);
  assert.equal(k.db.prepare('SELECT count(*) n FROM files').get().n, 0);
  const { entry } = await k.remember(candidate(text, { entryType: undefined, sensitivity: 'private' }));
  await k.rebuild();
  const { entry: stored } = await k.context(entry.id, { sessionId: 'demo:a' });
  assert.equal(stored.text, '私密笔记正文\n第二行内容');
  assert.equal(stored.entry_type, 'fact');
  assert.equal(stored.signature, entry.signature);
});

test('I9/I12：删除整个索引后，从 Markdown 恢复单条隐私、共享与归档状态', async (t) => {
  const { k, open, root } = await sandbox(t, { domains: [defineDomain({
    id: 'demo', shareableByDefault: true, requireSignature: true,
  })] });
  const { entry, path: file } = await k.remember(candidate('只在原始会话使用的提醒', {
    sensitivity: 'private', shareable: false,
  }));
  const other = { sessionId: 'demo:b', query: '提醒' };
  assert.equal(await k.context(entry.id, other), null);
  const [block] = parseMarkdownFile(await fs.readFile(file, 'utf8'));
  assert.equal(block.sensitivity, 'private');
  assert.equal(block.shareable, false);
  await k.close();
  // 不复用原 SQLite，排除从旧行侥幸恢复的可能。
  const fresh = await open({ config: { storage: { dbPath: path.join(root, 'fresh.db') } } });
  assert.equal((await fresh.search(other)).entries.length, 0);
  assert.equal(await fresh.context(entry.id, other), null);
  const same = await fresh.context(entry.id, { sessionId: 'demo:a' });
  assert.equal(same.entry.sensitivity, 'private');
  assert.equal(same.entry.shareable, false);
  assert.equal(same.entry.text, entry.text);
});

test('旧格式优先保留同域原索引权限，两份记录都缺失时限制在原会话并留审计', async (t) => {
  const { k, open, root } = await sandbox(t);
  const { entry, path: file } = await k.remember(candidate('旧版的个人记事内容', { sensitivity: 'private' }));
  const original = await fs.readFile(file, 'utf8');
  const legacy = original.replace(/^  (sensitivity|shareable|identity_scope|archived_topic): .*\n/gm, '');
  await fs.writeFile(file, legacy);
  const r = await k.rebuild();
  assert.equal(await k.context(entry.id, { sessionId: 'demo:b' }), null);
  assert.equal(r.legacyAccess?.preserved, 1);
  await k.close();
  const fresh = await open({ domains: [defineDomain({ id: 'demo', defaultSensitivity: 'shared', shareableByDefault: true })],
    config: { storage: { dbPath: path.join(root, 'old.db') }, privacy: { crossSessionSensitivity: true } } });
  assert.deepEqual(fresh.db.prepare('SELECT sensitivity, shareable FROM entries').get(), { sensitivity: 'private', shareable: 0 });
  assert.equal(await fresh.context(entry.id, { sessionId: 'demo:b' }), null);
  assert.equal((await fresh.context(entry.id, { sessionId: 'demo:a' })).entry.text, entry.text);
  await fresh.audit.flush();
  assert.match(await fs.readFile(path.join(root, 'audit', 'rebuild-identity-defaulted.log'), 'utf8'), /demo/);
  assert.equal(await fs.readFile(file, 'utf8'), legacy);
});

test('I5：坏 Markdown、来源读取失败或写表异常均不清空有效索引', async (t) => {
  const { k } = await sandbox(t);
  const { entry, path: file } = await k.remember(candidate('重建失败要保留有效数据'));
  const md = await fs.readFile(file, 'utf8');
  const snapshot = () => ['entries', 'files', 'entry_triples', 'entries_fts', 'entries_fts_cold',
    'vec_shards', 'entry_links', ...(k.vec.enabled ? ['entries_vec'] : [])]
    .map((table) => k.db.prepare('SELECT * FROM ' + table).all());
  const before = snapshot();
  for (const bad of ['', '   ', md.replace(/^recorded_at: .+$/m, 'recorded_at: invalid'),
    md.replace(/^topic_tags: .+$/m, 'topic_tags: [broken'), md + md, '## malformed\ntext: |\n  损坏块\n']) {
    await fs.writeFile(file, bad);
    await assert.rejects(k.rebuild(), /Markdown|重建|rebuild/);
    assert.deepEqual(snapshot(), before);
  }
  await fs.writeFile(file, md);
  k.db.exec("CREATE TEMP TRIGGER fail_write BEFORE INSERT ON entry_triples BEGIN SELECT RAISE(ABORT,'test-index-error'); END;");
  await assert.rejects(k.rebuild(), /test-index-error/);
  assert.deepEqual(snapshot(), before);
  k.db.exec('DROP TRIGGER fail_write');
  await fs.unlink(file);
  await fs.mkdir(file);
  await assert.rejects(k.rebuild());
  assert.deepEqual(snapshot(), before);
  assert.equal((await k.context(entry.id, { sessionId: 'demo:a' })).entry.text, entry.text);
});

test('I12：路径中的同名目录和域名不改变冷热分桶，100 号分片可回读', async (t) => {
  assert.deepEqual(parsePartPath(partFileName('2026-12-31', 100)), { date: '2026-12-31', part: 100 });
  assert.equal(domainIdOfPath('root/domains/cold/2026-10-01.md'), 'cold');
  assert.equal(isColdPath('cold/root/domains/cold/2026-10-01.md'), false);
  assert.equal(isColdPath('C:\\root\\cold\\domains\\2026-10.md'), true);
  const { k } = await sandbox(t, { subdir: 'cold', domains: [defineDomain({ id: 'cold' })] });
  const { entry } = await k.remember(candidate('目录同名的热记忆', { domainId: 'cold' }));
  await k.rebuild();
  assert.deepEqual({ ...k.db.prepare('SELECT domain_id, entry_id FROM entries_fts').get() },
    { domain_id: 'cold', entry_id: entry.id });
  assert.equal(k.db.prepare('SELECT count(*) AS n FROM entries_fts_cold').get().n, 0);
});

test('I3：排序不同的共同命中按同一对统计，遗忘后重放日志与声明边均不复活', async (t) => {
  const { k } = await sandbox(t);
  const a = (await k.remember(candidate('曾经爱喝茉莉花茶'))).entry.id;
  const b = (await k.remember(candidate('每天早晨习惯慢跑', {
    evidenceLinks: [{ entry_id: a, type: 'support' }],
  }))).entry.id;
  const log = k.db.prepare("INSERT INTO retrieval_log VALUES (?, 'demo', ?, ?)");
  for (const [i, ids] of [[a, b], [b, a], [a, b]].entries()) log.run('pair' + i, JSON.stringify(ids), Date.now());
  assert.equal(mineCooccurrenceLinks(k.db).edges, 2);
  await k.lifecycle.forget(a, { confirmId: a });
  assert.equal(mineCooccurrenceLinks(k.db).edges, 0);
  await k.rebuild();
  assert.equal(k.db.prepare('SELECT count(*) AS n FROM entry_links WHERE entry_id = ? OR linked_id = ?').get(a, a).n, 0);
});

test('I5：切换向量维度失败保留旧表和元数据，成功时缓存与实际字节数一致', async (t) => {
  const { k, open } = await sandbox(t);
  const { path: file } = await k.remember(candidate('向量缓存测试内容'));
  const md = await fs.readFile(file, 'utf8');
  await k.close();
  const opts = { embedder: createHashEmbedder(64), config: { embedding: { dim: 64 } } };
  await fs.writeFile(file, md.replace(/^observed_at: .+$/m, 'observed_at: broken'));
  if (!k.vec.enabled) {
    // 精简安装无向量表，更换嵌入器不得触发自动重建。手工重建仍应拦截损坏的来源。
    const disabled = await open(opts);
    assert.equal(disabled.vec.enabled, false);
    assert.equal(disabled.db.prepare('SELECT dim FROM model_meta').get().dim, 32);
    await assert.rejects(disabled.rebuild(), /Markdown/);
    assert.equal(disabled.db.prepare('SELECT embedding_pending FROM entries').get().embedding_pending, 1);
    await fs.writeFile(file, md);
    assert.equal((await disabled.rebuild()).entries, 1);
    assert.equal((await disabled.dream()).steps.s9b.skipped, 'vec-disabled');
    return;
  }
  await assert.rejects(open(opts), /Markdown/);
  const same = await open();
  assert.equal(same.db.prepare('SELECT dim FROM model_meta').get().dim, 32);
  assert.equal(same.db.prepare('SELECT length(embedding) AS n FROM entries_vec').get().n, 32 * 4);
  await same.close();
  await fs.writeFile(file, md);
  const next = await open(opts);
  assert.equal(next.db.prepare('SELECT dim FROM model_meta').get().dim, 64);
  assert.equal(next.db.prepare('SELECT length(embedding) AS n FROM entries_vec').get().n, 64 * 4);
  assert.equal(next.db.prepare('SELECT count(*) AS n FROM embedding_cache WHERE length(embedding) != dim * 4').get().n, 0);
});

test('向量分片全量对账能补回缺失的域，缺少可选扩展时整轮维护仍可完成', async (t) => {
  const { k } = await sandbox(t);
  await k.remember(candidate('长途旅行准备的物品清单'));
  k.db.exec('DELETE FROM vec_shards');
  const r = await k.dream();
  if (k.vec.enabled) {
    assert.equal(k.vec.shardCount('demo'), 1);
    assert.deepEqual(r.steps.s9b.drift, [{ domainId: 'demo', recorded: 0, actual: 1 }]);
  } else {
    assert.equal(r.steps.s9b.skipped, 'vec-disabled');
    assert.equal(k.vec.shardCount('demo'), 0);
  }
  assert.equal((await k.search({ sessionId: 'demo:a', query: '物品清单' })).entries.length, 1);
});

test('未生成向量的条目遗忘不误减分片计数，无模型维护实例仍可清理已有向量', async (t) => {
  const { k, open } = await sandbox(t);
  const { entry } = await k.remember(candidate('需要清理的现有向量'));
  const hadStorage = k.vec.enabled;
  await k.close();
  const offline = await open({ embedder: null, embeddingWorker: false });
  assert.equal(offline.vec.enabled, false);
  const pending = (await offline.remember(candidate('离线新增的不带向量的条目'))).entry;
  await offline.forget(pending.id, { confirmId: pending.id });
  assert.equal(offline.vec.shardCount('demo'), hadStorage ? 1 : 0);
  await offline.forget(entry.id, { confirmId: entry.id });
  assert.equal(offline.vec.shardCount('demo'), 0);
  if (hadStorage) assert.equal(offline.db.prepare('SELECT count(*) n FROM entries_vec').get().n, 0);
  assert.equal((await offline.tombstonedIds()).size, 2);
});
