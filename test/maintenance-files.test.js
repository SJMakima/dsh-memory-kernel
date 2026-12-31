import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { candidate, sandbox } from '../fixtures/maintenance.js';
import { inspectStorage } from '../src/index.js';
import { parseMarkdownFile } from '../src/storage/md.js';

const age = (k, id) => {
  const old = Date.now() - 100 * 864e5;
  k.db.prepare('UPDATE entries SET persistence_at_decay=0.05, last_decay_at=?, last_activated_at=? WHERE id=?').run(old, old, id);
};

test('冷存：目标不可写时原文和热索引仍在，恢复目录后可重新归档并重建', async (t) => {
  const { k, root } = await sandbox(t);
  const { entry, path: src } = await k.remember(candidate('去年冬天调整过的配置记录'));
  age(k, entry.id);
  const blocked = path.join(root, 'cold', 'demo');
  await fs.mkdir(path.dirname(blocked), { recursive: true });
  await fs.writeFile(blocked, '这里应当是目录');
  assert.equal((await k.dream()).steps.s8.archived, 0);
  assert.equal(parseMarkdownFile(await fs.readFile(src, 'utf8'))[0].text, entry.text);
  assert.equal(k.db.prepare('SELECT cold FROM entries').get().cold, 0);
  assert.equal(k.db.prepare('SELECT COUNT(*) n FROM entries_fts').get().n, 1);
  await fs.unlink(blocked);
  assert.equal((await k.dream()).steps.s8.archived, 1);
  assert.equal((await inspectStorage(root)).ok, true);
  await k.rebuild();
  assert.equal(k.db.prepare('SELECT cold FROM entries').get().cold, 1);
  assert.equal(k.db.prepare('SELECT COUNT(*) n FROM entries_fts_cold').get().n, 1);
  assert.equal((await inspectStorage(root)).ok, true);
});

test('补证据：并发添加去重、跳过未入库候选，冷条目仍留在原月文件', async (t) => {
  const { k, root } = await sandbox(t);
  const { entry: a, path: hot } = await k.remember(candidate('团队配置调整依据'));
  const b = (await k.remember(candidate('第一组配置使用情况'))).entry;
  const c = (await k.remember(candidate('第二组配置使用情况'))).entry;
  const support = { entry_id: b.id, type: 'support' };
  const cause = { entry_id: c.id, type: 'causal' };
  assert.deepEqual(await Promise.all([
    k.write.appendEvidenceLinks(a.id, [support, support, { ...support, entry_id: 'not-saved' }]),
    k.write.appendEvidenceLinks(a.id, [cause]),
  ]), [true, true]);
  assert.equal(await k.write.appendEvidenceLinks(a.id, [support]), false);
  assert.equal(k.db.prepare('SELECT COUNT(*) n FROM entry_links WHERE entry_id = ?').get(a.id).n, 2);
  const row = parseMarkdownFile(await fs.readFile(hot, 'utf8')).find((e) => e.id === a.id);
  assert.equal(row.evidence_links.length, 2);
  assert.deepEqual((await inspectStorage(root)).issues, []);
  age(k, a.id);
  assert.equal((await k.dream()).steps.s8.archived, 1);
  assert.equal(await k.write.appendEvidenceLinks(a.id, [{ ...cause, type: 'support' }]), true);
  assert.ok(!(await fs.readFile(hot, 'utf8')).includes('## ' + a.id));
  await k.rebuild();
  assert.equal(k.db.prepare('SELECT COUNT(*) n FROM entry_links WHERE entry_id = ?').get(a.id).n, 3);
  assert.deepEqual((await inspectStorage(root)).issues, []);
});

test('人工对齐身份后立即核对文件、记忆行和全文索引', async (t) => {
  const { root, k } = await sandbox(t);
  for (const value of ['咖啡', '花茶']) {
    await k.remember(candidate('用户喜欢喝' + value, { triples: [{ subject: '用户', attribute: '饮料', value }] }));
  }
  const [fork] = k.listIdentityForks('demo');
  const r = await k.resolveIdentityFork({ domainId: 'demo', subjectKey: fork.subject_key,
    attribute: fork.attribute, keepEntryId: fork.members[0].entryId });
  assert.equal(r.aligned, 1);
  assert.deepEqual((await inspectStorage(root)).issues, []);
});
