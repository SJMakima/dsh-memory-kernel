import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { parseMarkdownFile } from '../src/storage/md.js';
import { candidate, sandbox } from '../fixtures/maintenance.js';

const confirm = { subject: '测试用户', method: 'human' };
function enqueue(k, payload, expires = Date.now() + 86400000) {
  return k.db.prepare(`INSERT INTO pending_candidates(domain_id,payload,enqueued_at,expire_at,reason)
    VALUES ('demo', ?, ?, ?, 'confirm')`).run(JSON.stringify(payload), Date.now(), expires).lastInsertRowid;
}

test('T13：人工确认的四项证据、重要性和文件校验值从首次落盘就一致，重建后仍在', async (t) => {
  const { k } = await sandbox(t);
  const q = enqueue(k, candidate('希望按月整理相册'));
  const approved = await k.memory.write.confirmApprove(q, confirm);
  assert.equal(approved.ok, true);
  const { entry, path: file } = approved.result;
  const evidence = entry.provenance.confirm;
  assert.equal(evidence?.subject, confirm.subject);
  assert.equal(evidence.method, 'human');
  assert.ok(Number.isFinite(evidence.at));
  assert.match(evidence.candidateHash, /^sha256:[\da-f]{64}$/);
  assert.equal(entry.importance, 0.7);
  const [md] = parseMarkdownFile(await fs.readFile(file, 'utf8'));
  assert.deepEqual(md.provenance.confirm, evidence);
  assert.equal(k.files.fileRow(file).sha256, await k.files.fileShaOnDisk(file));
  await k.rebuild();
  const after = await k.context(entry.id, { sessionId: 'demo:a' });
  assert.deepEqual(after.entry.provenance.confirm, evidence);
  assert.equal(after.entry.importance, 0.7);
});

test('并发点击确认只落一份，确认中不能同时拒绝', async (t) => {
  const { k } = await sandbox(t);
  const q = enqueue(k, candidate('并发确认只能写一次'));
  const [first, repeat, reject] = await Promise.all([
    k.write.confirmApprove(q, confirm), k.write.confirmApprove(String(q), confirm), k.write.confirmReject(q),
  ]);
  assert.equal(first.ok, true);
  assert.equal(repeat.ok, false);
  assert.equal(reject.ok, false);
  assert.equal(k.db.prepare('SELECT COUNT(*) AS n FROM entries').get().n, 1);
  assert.equal(k.write.confirmQueue().length, 0);
});

test('确认池与自动判重隔离，配额耗尽仍留原队列，过期候选不能通过', async (t) => {
  const { k } = await sandbox(t, { config: { write: { dailyQuotaPerDomain: { default: 0 } } } });
  const payload = candidate('日常希望早晨看到新闻摘要');
  const q = enqueue(k, payload);
  await k.write.classifyNovelty({ ...payload, triples: [] }, k.domains.get('demo'));
  assert.equal(k.write.confirmQueue().length, 1);
  const refused = await k.write.confirmApprove(q, confirm);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'quota-full');
  assert.equal(k.write.confirmQueue()[0].id, q);
  assert.equal(k.db.prepare("SELECT COUNT(*) n FROM pending_candidates WHERE reason != 'confirm'").get().n, 0);
  k.cfg.write.dailyQuotaPerDomain.default = 5;
  const expired = enqueue(k, payload, Date.now() - 10);
  assert.equal((await k.write.confirmApprove(expired, confirm)).error, 'expired');
  assert.equal(k.db.prepare('SELECT COUNT(*) n FROM entries').get().n, 0);
  assert.equal((await k.write.confirmApprove(q, confirm)).ok, true);
});
