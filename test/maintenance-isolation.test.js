import test from 'node:test';
import assert from 'node:assert/strict';
import { candidate, sandbox } from '../fixtures/maintenance.js';
import { getVocab } from '../src/core/vocab.js';

const profile = (subject, value) => candidate(subject + '喜欢' + value, {
  triples: [{ subject, attribute: '爱喝', value }],
});

test('两个资料目录使用同名域时，写入键、重建、词表及运行时同义词相互独立', async (t) => {
  const config = (alias, word) => ({
    write: { p0aBypassRouting: true, attributeAliases: { 爱喝: alias } },
    retrieve: { queryExpansion: true, synonymGroups: [['饮料', word]] },
  });
  const { k: a } = await sandbox(t, { config: config('茶饮', '红茶') });
  const { k: b } = await sandbox(t, { config: config('饮品', '咖啡') });
  await a.remember(profile('清风', '红茶'));
  await b.remember(profile('明月', '咖啡'));
  const key = (k) => k.db.prepare('SELECT attribute FROM entry_triples').get().attribute;
  assert.equal(key(a), '茶饮');
  assert.equal(key(b), '饮品');
  await a.rebuild();
  assert.equal(key(a), '茶饮');
  assert.deepEqual([...getVocab(a.db, 'demo').subjects], ['清风']);
  assert.deepEqual([...getVocab(b.db, 'demo').subjects], ['明月']);
  const count = (k) => k.retrieve.ftsSearch('饮料', 'demo', 5).length;
  assert.deepEqual([count(a), count(b)], [1, 1]);
  assert.ok(a.health.applyConfigPatch({ retrieve: { synonymGroups: [] } }).applied.includes('retrieve.synonymGroups'));
  assert.deepEqual([count(a), count(b)], [0, 1]);
  assert.equal(b.retrieve.tripleSearch('爱喝', 'demo', 5).length, 1);
  assert.deepEqual(a.health.synonymDiagnostics('饮料').expansionWords, []);
  assert.deepEqual(b.health.synonymDiagnostics('饮料').expansionWords, ['咖啡']);
  assert.equal(a.health.synonymDiagnostics('爱喝').expandedQuery, '茶饮');
});

test('已打开的只读连接能看见新主体，遗忘后读写双方都丢弃旧词表', async (t) => {
  const { k, open } = await sandbox(t, { singleWriter: true });
  const r = await open({ singleWriter: 'shared' });
  const terms = (x) => [...getVocab(x.db, 'demo').subjects];
  assert.deepEqual(terms(r), []);
  const { entry } = await k.remember(profile('青石街', '乌龙茶'));
  assert.deepEqual(terms(k), ['青石街']);
  assert.deepEqual(terms(r), ['青石街']);
  await k.forget(entry.id, { confirmId: entry.id });
  assert.deepEqual(terms(k), []);
  assert.deepEqual(terms(r), []);
});
