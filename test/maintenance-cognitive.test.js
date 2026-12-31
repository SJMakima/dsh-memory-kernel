import test from 'node:test';
import assert from 'node:assert/strict';
import { candidate, sandbox } from '../fixtures/maintenance.js';

async function seed(t, { floor = 'normal', tags = ['工作', '生活'], ...entry } = {}) {
  const { k } = await sandbox(t, { config: { write: { p0aBypassRouting: true },
    cognitive: { l2: { minEntries: 3 }, l3: { floor, minScenarios: 2 } } } });
  const ids = [];
  for (const topic of tags) {
    for (let i = 0; i < 3; i++) {
      ids.push((await k.remember(candidate(topic + '的第' + i + '条事实', { topicTags: [topic], ...entry }))).entry.id);
    }
  }
  const c = k.memory.cognitive;
  await c.rebuild();
  return { k, c, ids };
}

test('遗忘移除活动及退役 L2 副本内的事实值，回放遗忘记录也会再次清理', async (t) => {
  const { k, c, ids } = await seed(t);
  await k.remember(candidate('工作的第四条事实', { topicTags: ['工作'] }));
  await c.rebuild();
  const copied = () => k.db.prepare("SELECT id, payload FROM derived_objects WHERE layer='L2' AND instr(payload, ?) > 0").all(ids[0]);
  const old = copied();
  assert.equal(old.length, 2);
  const result = await k.forget(ids[0], { confirmId: ids[0] });
  assert.equal(result.positions.derivedRedacted, 2);
  assert.deepEqual(copied(), []);
  assert.equal(c.inspect({ domainId: 'demo', layer: 'L2' }).objects.length, 1);
  k.db.prepare('UPDATE derived_objects SET payload = ? WHERE id = ?').run(old[0].payload, old[0].id);
  await k.rebuild();
  assert.deepEqual(copied(), []);
});

test('T22：重复派生与整库重建不会更换未变画像的 ID、堆积 retired 版本或断开来源边', async (t) => {
  const { k, c } = await seed(t);
  const rows = () => k.db.prepare('SELECT id, status, sources FROM derived_objects ORDER BY id').all();
  const before = rows();
  assert.equal(before.length, 3);
  await k.rebuild();
  assert.equal(k.db.prepare("SELECT COUNT(*) n FROM entry_links WHERE source='cognitive'").get().n, 8);
  for (let i = 0; i < 4; i++) {
    const result = await c.rebuild();
    assert.equal(result.kept.length, 3);
    assert.deepEqual(result.activated, []);
    assert.deepEqual(result.retired, []);
  }
  assert.deepEqual(rows(), before);
});

test('I13/I14：话题改变、断边、异常层级均立即阻断读取，重建可恢复完整关系', async (t) => {
  const { k, c, ids } = await seed(t);
  const personas = () => c.inspectFor({ sessionId: 'demo:a', layer: 'L3' }).objects;
  assert.equal(personas().length, 1);
  k.db.prepare('UPDATE entries SET topic_tags = ? WHERE id = ?').run('["新话题"]', ids[0]);
  assert.equal(personas().length, 0);
  k.db.prepare('UPDATE entries SET topic_tags = ? WHERE id = ?').run('["工作"]', ids[0]);
  k.db.prepare("DELETE FROM entry_links WHERE source='cognitive' AND linked_id = ?").run(ids[0]);
  assert.equal(personas().length, 0);
  await c.rebuild();
  assert.equal(personas().length, 1);
  const [p] = personas();
  k.db.prepare('UPDATE derived_objects SET sources = ? WHERE id = ?').run(JSON.stringify([p.id]), p.id);
  assert.deepEqual(personas(), []);
  await c.rebuild();
  assert.equal(personas().length, 1);
});

test('T01：原话移除或改域即断链，不能继续用旧场景，来源不足则退出有效集', async (t) => {
  const { k, c, ids } = await seed(t, { tags: ['生活'] });
  await k.appendTranscript({ sessionId: 'demo:a', messages: [{ role: 'user', content: '每天喝茶' }] });
  const { id } = k.db.prepare('SELECT id FROM transcript').get();
  const provenance = { ...candidate('来源').provenance, message_ids: [String(id)] };
  k.db.prepare('UPDATE entries SET provenance = ? WHERE id = ?').run(JSON.stringify(provenance), ids[0]);
  await c.rebuild();
  assert.equal(c.evidenceChain(ids[0]).chainClosed, true);
  assert.equal(c.inspectFor({ sessionId: 'demo:a' }).objects.length, 1);
  k.db.prepare("UPDATE transcript SET domain_id = 'other' WHERE id = ?").run(id);
  assert.equal(c.evidenceChain(ids[0]).chainClosed, false);
  assert.equal(c.inspectFor({ sessionId: 'demo:a' }).objects.length, 0);
  k.db.prepare('DELETE FROM transcript WHERE id = ?').run(id);
  assert.equal(c.inspectFor({ sessionId: 'demo:a' }).objects.length, 0);
  await c.rebuild();
  assert.equal(c.stats().byStatus.active ?? 0, 0);
});

test('同一个条目的重复标签和多条三元组不能冒充多份独立证据', async (t) => {
  const { k } = await sandbox(t);
  await k.remember(candidate('同一来源的两条属性', {
    topicTags: ['工作', '工作', '工作'],
    triples: ['职位', '部门'].map((attribute) => ({ subject: '用户', attribute, value: '测试' })),
  }));
  const result = await k.memory.cognitive.rebuild();
  assert.deepEqual(result.activated, []);
});

test('T27：私密源继承到场景和画像，先做授权再计 limit，错误隐私下限不产画像', async (t) => {
  const { k, c } = await seed(t, { tags: ['A'], sensitivity: 'private' });
  for (let i = 0; i < 3; i++) await k.remember(candidate('可见来源第' + i + '条', { topicTags: ['Z'] }));
  await c.rebuild();
  const mine = c.inspectFor({ sessionId: 'demo:a' });
  assert.equal(mine.objects[0].sensitivity, 'restricted');
  assert.equal(c.inspectFor({ sessionId: 'demo:a', layer: 'L3' }).objects[0].sensitivity, 'restricted');
  const other = c.inspectFor({ sessionId: 'demo:b', limit: 1 });
  assert.equal(other.denied, 1);
  assert.equal(other.objects[0].payload.topicTag, 'Z');
  k.cfg.cognitive.l3.floor = 'unknown';
  assert.equal((await c.rebuild()).l3Skipped, true);
  assert.equal(c.inspect({ domainId: 'demo', layer: 'L3' }).objects.length, 0);
});

test('I5：从头派生失败不会先删旧画像，列表损坏时只让该对象失效', async (t) => {
  const { k, c } = await seed(t);
  k.db.exec("CREATE TEMP TRIGGER fail_derived BEFORE INSERT ON derived_objects BEGIN SELECT RAISE(ABORT, 'derived-error'); END;");
  await assert.rejects(c.rebuildFromScratch(), /derived-error/);
  assert.equal(c.inspect({ domainId: 'demo', layer: 'L3' }).objects.length, 1);
  k.db.exec("UPDATE derived_objects SET sources = 'broken' WHERE layer = 'L3'");
  assert.deepEqual(c.inspect({ domainId: 'demo', layer: 'L3' }).objects, []);
});
