import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { candidate, sandbox } from '../fixtures/maintenance.js';
import { defineDomain } from '../src/adapters/local-archive.js';
import { localDate } from '../src/core/diary.js';

test('日记：新 SQLite 自动恢复已注册域的日记，CRLF 与一级标题不会污染正文', async (t) => {
  const { k, open, root } = await sandbox(t);
  const { entry } = await k.remember(candidate('傍晚在茶园看晚霞'));
  const date = localDate(entry.observed_at);
  const result = await k.diary.ensure({ domainId: 'demo', date });
  assert.ok(result.written);
  const original = k.diary.get('demo', date);
  const md = (await fs.readFile(result.path, 'utf8')).replace(/\r?\n/g, '\r\n');
  await fs.writeFile(result.path, '\uFEFF' + md);
  await k.close();
  const fresh = await open({ config: { storage: { dbPath: path.join(root, 'restored.db') } } });
  const restored = fresh.diary.get('demo', date);
  assert.equal(restored.content, original.content);
  assert.equal(restored.generated_by, original.generated_by);
  assert.equal(fresh.diary.search('茶园', { domainId: 'demo' }).length, 1);
  assert.equal((await fresh.rebuild()).diary.count, 1);
  assert.equal(fresh.db.prepare('SELECT count(*) n FROM diary_fts').get().n, 1);
});

test('日记：坏文件与插入失败均保留旧日记和 FTS，其他域仍能重放', async (t) => {
  const { k, root } = await sandbox(t, { domains: ['demo', 'other'].map((id) => defineDomain({ id })) });
  const date = '2026-10-09';
  const place = async (domain, text, dt = date) => {
    const dir = path.join(root, 'domains', domain, 'diary');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, dt + '.md'), text);
  };
  await place('demo', '原有内容保留');
  await place('other', '旧日记');
  assert.deepEqual((await k.rebuild()).diary, { count: 2, failedDomains: [] });
  const before = k.diary.get('demo', date);
  await place('demo', '这是应该回滚的变更');
  await place('demo', '---\ndomain: other\n---\n错误域', '2026-10-10');
  await place('other', '新的日记内容');
  assert.deepEqual((await k.rebuild()).diary, { count: 1, failedDomains: ['demo'] });
  assert.deepEqual(k.diary.get('demo', date), before);
  assert.equal(k.diary.get('other', date).content, '新的日记内容');
  await place('demo', '', '2026-10-10');
  await assert.rejects(k.diary.rebuildFromMd('demo'), /正文为空/);
  await place('demo', '第二天内容', '2026-10-10');
  k.db.exec("CREATE TEMP TRIGGER broken_diary BEFORE INSERT ON diary WHEN new.date = '2026-10-10' BEGIN SELECT RAISE(ABORT,'insert-failure'); END;");
  await assert.rejects(k.diary.rebuildFromMd('demo'), /insert-failure/);
  assert.deepEqual(k.diary.get('demo', date), before);
  assert.equal(k.diary.search('原有内容', { domainId: 'demo' }).length, 1);
  assert.equal(k.db.prepare('SELECT count(*) n FROM diary_fts').get().n, 2);
});
