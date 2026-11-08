/**
 * 【外审二十九轮修复回归】P1-01 动态 R_v / P1-02 证据链准入 / P1-03 稳定身份摘要。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createKernel } from '../src/kernel.js';
import { defineDomain } from '../src/adapters/local-archive.js';
import { createHashEmbedder } from '../src/adapters/hash-embedder.js';
import { RULE_VERSION, currentRuleVersion } from '../src/core/cognitive.js';
import { governanceVersion } from '../src/core/governance.js';

const DIM = 32;
let seq = 0;

function candidate(text, triples, extra = {}) {
  seq += 1;
  return {
    domainId: 'demo',
    text,
    entryType: 'fact',
    topicTags: extra.topicTags ?? ['偏好'],
    triples,
    sourceRef: { adapter_id: 'demo', locator: `t${seq}` },
    provenance: {
      session_id: extra.sessionId ?? 'demo:s1',
      message_ids: extra.messageIds ?? [],
      extract_task_id: 'manual',
      model_version: 'manual',
      extracted_at: Date.now(),
      source_content_hash: '',
    },
    ...(extra.sensitivity ? { sensitivity: extra.sensitivity } : {}),
  };
}

async function boot(l3 = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-fix-'));
  const archive = path.join(root, 'archive');
  await fs.mkdir(archive, { recursive: true });
  const kernel = await createKernel({
    config: {
      storage: { root, dbPath: path.join(root, 'index.db') },
      embedding: { dim: DIM },
      cognitive: { l3: { floor: 'normal', minScenarios: 2, ...l3 } },
    },
    domains: [defineDomain({ id: 'demo', dir: archive })],
    embedder: createHashEmbedder(DIM),
    gitInit: false,
  });
  await kernel.init();
  return { kernel, root };
}

const cleanup = async (root) => fs.rm(root, { recursive: true, force: true });

async function seedThree(kernel) {
  for (const [t, tr] of [
    ['用户喜欢喝咖啡', [{ subject: '用户', attribute: '饮品偏好', value: '咖啡' }]],
    ['用户偏爱夜写代码', [{ subject: '用户', attribute: '作息偏好', value: '夜猫子' }]],
    ['用户喜欢简洁回复', [{ subject: '用户', attribute: '风格偏好', value: '简洁' }]],
  ]) await kernel.remember(candidate(t, tr));
}

/* ── P1-01：规则参数热改 → R_v 指纹变 → 旧对象失效、按新参数重建 ── */

test('P1-01 · minEntries 热改：R_v 变（G_v 不变）→ 旧场景失效；阈值抬升后不复活', async () => {
  const { kernel, root } = await boot();
  await seedThree(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects.length, 1);

  const gvBefore = governanceVersion(kernel.cfg);
  const rvBefore = currentRuleVersion(kernel.cfg);
  kernel.health.applyConfigPatch({ cognitive: { l2: { minEntries: 4 } } });
  assert.equal(governanceVersion(kernel.cfg), gvBefore, 'cognitive 参数属 R_v 不属 G_v（§4.7 裁定）');
  assert.notEqual(currentRuleVersion(kernel.cfg), rvBefore, '参数指纹变 → R_v 变（P1-01 修复核心）');

  // 读取期：旧对象 R_v 不匹配 → fail-closed（即使它本轮不会进 computed 也不能装有效）
  const mid = kernel.memory.cognitive.inspect({ domainId: 'demo' });
  assert.equal(mid.objects.length, 0, '阈值抬升 → 旧场景不得继续有效');

  // 重建：3 条 < minEntries=4 → 不产新版本；旧版本 retired（不是永远吊着）
  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(r.activated.length, 0);
  const row = kernel.db.prepare(`SELECT status FROM derived_objects`).get();
  assert.equal(row.status, 'stale', '本轮未生成的旧逻辑对象被主动物化失效（stale：规则变化待重算，非 retired）');

  await kernel.close();
  await cleanup(root);
});

test('P1-01 · AR-06 场景：floor 热改抬升 → 旧敏感度 Persona 不得继续有效', async () => {
  const { kernel, root } = await boot();
  // 两个场景 → 1 个画像
  for (const [t, tr, tag] of [
    ['用户喜欢喝咖啡', [{ subject: '用户', attribute: '饮品偏好', value: '咖啡' }], '偏好'],
    ['用户偏爱夜写代码', [{ subject: '用户', attribute: '作息偏好', value: '夜猫子' }], '偏好'],
    ['用户喜欢简洁回复', [{ subject: '用户', attribute: '风格偏好', value: '简洁' }], '偏好'],
    ['用户每天晨跑', [{ subject: '用户', attribute: '锻炼习惯', value: '晨跑' }], '日常'],
    ['用户周末做饭', [{ subject: '用户', attribute: '饮食习惯', value: '做饭' }], '日常'],
    ['用户早睡', [{ subject: '用户', attribute: '睡眠习惯', value: '早睡' }], '日常'],
  ]) await kernel.remember(candidate(t, tr, { topicTags: [tag] }));
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const p1 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects[0];
  assert.equal(p1.sensitivity, 'normal', 'floor=normal 时全 normal 来源 → normal');

  // 热改 floor: normal → restricted（外审的原始攻击场景）
  kernel.health.applyConfigPatch({ cognitive: { l3: { floor: 'restricted' } } });
  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const p2 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects[0];
  assert.equal(p2.sensitivity, 'restricted', '新版本按新 floor 生效（AR-06 硬下限兑现）');
  assert.notEqual(p1.id, p2.id, '版本更替，不是 kept 保留旧敏感度对象');
  const dup = kernel.db.prepare(
    `SELECT COUNT(*) c FROM derived_objects WHERE logical_key = ? AND status = 'active'`).get(p2.logicalKey).c;
  assert.equal(dup, 1, '无双活跃：旧敏感度对象已 retired');

  await kernel.close();
  await cleanup(root);
});

/* ── P1-02：孤证不参与派生 ── */

test('P1-02 · 证据链准入：编造回链的孤证被排除出 S_live', async () => {
  const { kernel, root } = await boot();
  // 两条合法 manual 直写 + 一条编造 message_ids 的孤证
  await kernel.remember(candidate('用户喜欢喝咖啡', [{ subject: '用户', attribute: '饮品偏好', value: '咖啡' }]));
  await kernel.remember(candidate('用户偏爱夜写代码', [{ subject: '用户', attribute: '作息偏好', value: '夜猫子' }]));
  await kernel.remember(candidate('孤证：模型编的用户信条', [{ subject: '用户', attribute: '风格偏好', value: '简洁' }], { messageIds: ['999999'] }));

  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(r.activated.length, 0, '孤证被排除 → 只剩 2 条 < minEntries=3 → 不聚合');
  // 合法直写不受影响：补第三条合法事实 → 场景成立，且 facts 不含孤证
  await kernel.remember(candidate('用户周末爬山', [{ subject: '用户', attribute: '锻炼偏好', value: '爬山' }]));
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const obj = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];
  assert.equal(obj.payload.factCount, 3, '合法三条聚合成场景');
  assert.ok(!obj.payload.facts.some((f) => f.value === '简洁'), '孤证不在派生来源里');

  await kernel.close();
  await cleanup(root);
});

/* ── P1-03：L3 摘要重建等价（不依赖随机存储 ID） ── */

test('P1-03 · L3 重建等价：清空派生层后 sourceSetHash 稳定（L2 换了 ULID 也不变）', async () => {
  const { kernel, root } = await boot();
  for (const [t, tr, tag] of [
    ['用户喜欢喝咖啡', [{ subject: '用户', attribute: '饮品偏好', value: '咖啡' }], '偏好'],
    ['用户偏爱夜写代码', [{ subject: '用户', attribute: '作息偏好', value: '夜猫子' }], '偏好'],
    ['用户喜欢简洁回复', [{ subject: '用户', attribute: '风格偏好', value: '简洁' }], '偏好'],
    ['用户每天晨跑', [{ subject: '用户', attribute: '锻炼习惯', value: '晨跑' }], '日常'],
    ['用户周末做饭', [{ subject: '用户', attribute: '饮食习惯', value: '做饭' }], '日常'],
    ['用户早睡', [{ subject: '用户', attribute: '睡眠习惯', value: '早睡' }], '日常'],
  ]) await kernel.remember(candidate(t, tr, { topicTags: [tag] }));
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const l3v1 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects[0];
  const l2v1 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' }).objects;

  // 全量清空派生层（L2 全部换新 ULID）→ 重建
  await kernel.memory.cognitive.rebuildFromScratch({ domainIds: ['demo'] });
  const l3v2 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects[0];
  const l2v2 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' }).objects;

  assert.ok(l2v1.every((o) => !l2v2.some((n) => n.id === o.id)), '前置：L2 存储 ID 确实全换了');
  assert.equal(l3v1.sourceSetHash, l3v2.sourceSetHash, 'L3 来源摘要稳定（逻辑身份 + 内容哈希，不含 ULID）');
  assert.equal(l3v1.outputHash, l3v2.outputHash, 'L3 内容确定性');

  await kernel.close();
  await cleanup(root);
});
