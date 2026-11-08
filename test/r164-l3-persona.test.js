/**
 * 【R-164.3】L3 Persona 测试 —— AR-06 硬下限 + 跨层失效传播（docs/R-164-RFC.md Frozen r8）。
 *
 * 钉子对应（RFC §10 验收矩阵）：
 *   T03      L2→L3 画像有完整来源（sources = L2 派生对象，derived-from 边）
 *   T05跨层  删除 L1 → L2 失效 → L3 失效（递归来源闭包，不复活）
 *   T09      跨域派生默认拒绝（AD-03/I13：两域各自聚合，来源无跨域引用）
 *   T20      R_v 变化 → 旧派生对象失效（L2 被篡改 → L3 经闭包递归失效）
 *   T24      激活代际一致性（L1 变 → L2 新版本 → 旧 L3 不得与 L2 新版本混合注入）
 *   AR-06    L3-floor 硬下限（floor='sensitive' 时全 normal 来源的画像也是 sensitive；
 *            floor=null 时 L3 不生产——l3Skipped）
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

const DIM = 32;
let seq = 0;

function candidate(text, triples, extra = {}) {
  seq += 1;
  return {
    domainId: extra.domainId ?? 'demo',
    text,
    entryType: 'fact',
    topicTags: extra.topicTags ?? ['测试'],
    triples,
    sourceRef: { adapter_id: extra.domainId ?? 'demo', locator: `t${seq}` },
    provenance: {
      session_id: extra.sessionId ?? 'demo:s1',
      message_ids: extra.messageIds ?? [],   // 默认空 = manual 直写语义（P1-02 准入：编造回链的孤证不参与派生）
      extract_task_id: 'manual',
      model_version: 'manual',
      extracted_at: Date.now(),
      source_content_hash: '',
    },
    ...(extra.sensitivity ? { sensitivity: extra.sensitivity } : {}),
  };
}

async function boot(l3 = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-l3-'));
  const archive = path.join(root, 'archive');
  await fs.mkdir(archive, { recursive: true });
  const kernel = await createKernel({
    config: {
      storage: { root, dbPath: path.join(root, 'index.db') },
      embedding: { dim: DIM },
      cognitive: { l3: { floor: 'normal', minScenarios: 2, ...l3 } },   // 测试显式给 floor（生产默认 null 不产 L3）
    },
    domains: [
      defineDomain({ id: 'demo', dir: path.join(archive, 'demo') }),
      defineDomain({ id: 'other', dir: path.join(archive, 'other') }),
    ],
    embedder: createHashEmbedder(DIM),
    gitInit: false,
  });
  await kernel.init();
  return { kernel, root };
}

const cleanup = async (root) => fs.rm(root, { recursive: true, force: true });

/** 用户主题：两个话题各 3 条事实 → 2 个 L2 场景 → 1 个 L3 Persona。
 *  注意：同 (subject, attribute) 的写入走 update 取代（内核冲突治理语义）——
 *  夹具里每条事实的 attribute 必须唯一，否则互相顶掉凑不满场景。 */
async function seedTwoScenarios(kernel, { domainId = 'demo', sessionId = 'demo:s1', sensitivity } = {}) {
  const pref = [
    ['用户喜欢喝咖啡，每天两杯', [{ subject: '用户', attribute: '饮品偏好', value: '咖啡' }]],
    ['用户偏爱深夜写代码', [{ subject: '用户', attribute: '作息偏好', value: '夜猫子' }]],
    ['用户喜欢简洁的回复风格', [{ subject: '用户', attribute: '风格偏好', value: '简洁' }]],
  ];
  const daily = [
    ['用户每天早上跑步三公里', [{ subject: '用户', attribute: '锻炼习惯', value: '晨跑' }]],
    ['用户周末通常在家做饭', [{ subject: '用户', attribute: '饮食习惯', value: '做饭' }]],
    ['用户晚上十一点前睡觉', [{ subject: '用户', attribute: '睡眠习惯', value: '早睡' }]],
  ];
  for (const [t, tr] of pref) await kernel.remember(candidate(t, tr, { domainId, sessionId, topicTags: ['偏好'], sensitivity }));
  for (const [t, tr] of daily) await kernel.remember(candidate(t, tr, { domainId, sessionId, topicTags: ['日常'], sensitivity }));
}

/* ───────────────────── T03：L2→L3 画像有完整来源 ───────────────────── */

test('T03 · L3 Persona：两个 L2 场景聚合成画像，来源/边/内容完整', async () => {
  const { kernel, root } = await boot();
  await seedTwoScenarios(kernel);

  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(r.l3Skipped, false, 'floor 已定值 → L3 生产');
  assert.equal(r.activated.filter((k) => k.includes(':L2:')).length, 2);
  assert.equal(r.activated.filter((k) => k.includes(':L3:')).length, 1);

  const l3 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects;
  assert.equal(l3.length, 1);
  const p = l3[0];
  assert.equal(p.layer, 'L3');
  assert.equal(p.payload.scenarioCount, 2);
  assert.deepEqual(p.payload.scenarios.map((s) => s.logicalKey).sort(), ['demo:L2:用户:偏好', 'demo:L2:用户:日常']);   // L2 逻辑键带域前缀（入库形态），按 unicode 序
  assert.equal(p.sources.length, 2, '来源 = 两个 L2 派生对象');
  assert.ok(p.ruleVersion.startsWith(RULE_VERSION));
  assert.equal(p.ruleVersion, currentRuleVersion(kernel.cfg));

  // L2→L3 的 derived-from 边落库（L2 id 为 linked_id）
  const edges = kernel.db.prepare(
    `SELECT linked_id FROM entry_links WHERE entry_id = ? AND type = 'derived-from' AND source = 'cognitive'`).all(p.id);
  assert.deepEqual(edges.map((e) => e.linked_id).sort(), [...p.sources].sort());

  // 检索扩展白名单不被穿透
  const expandable = kernel.db.prepare(
    `SELECT COUNT(*) AS c FROM entry_links WHERE entry_id = ? AND type IN ('causal','support','coexist')`).get(p.id).c;
  assert.equal(expandable, 0);

  await kernel.close();
  await cleanup(root);
});

/* ── T05 跨层：删 L1 → L2 失效 → L3 递归失效 ── */

test('T05跨层 · 来源闭包递归：L1 被删 → L2 失效 → L3 即刻失效，不复活', async () => {
  const { kernel, root } = await boot();
  await seedTwoScenarios(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });

  const l2Before = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' }).objects;
  const victim = l2Before.find((o) => o.logicalKey.includes('偏好'));
  await kernel.lifecycle.forget(victim.sources[0], { confirmId: victim.sources[0] });

  // L2 失效（来源被删）：只有偏好场景失效，日常场景来源完好照常有效
  const l2After = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' });
  assert.equal(l2After.objects.length, 1, '日常场景存活');
  assert.ok(l2After.objects[0].logicalKey.includes('日常'));
  // L3 递归失效：它的 L2 来源之一不再有效
  const l3After = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' });
  assert.equal(l3After.objects.length, 0, 'L2 失效 → L3 即刻失效（跨层传播）');
  assert.equal(l3After.staleCount, 1, '失效被物化');

  // 不复活：重建后偏好场景来源不足 3 → 不产新 L2 → L3 场景数不足 2 → 也不产新 L3
  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(r.activated.filter((k) => k.includes(':L3:')).length, 0, '重建恢复正确状态，不是历史对象');

  await kernel.close();
  await cleanup(root);
});

/* ── T24：激活代际一致性 ── */

test('T24 · 代际一致：L2 换新版本后，依赖旧 L2 的 L3 不得混合注入', async () => {
  const { kernel, root } = await boot();
  await seedTwoScenarios(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const l3v1 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects[0];

  // 修改一条 L1（同 attribute 新值 → 走 update 取代）→ 偏好 L2 的来源被取代 → L2 将失效
  await kernel.remember(candidate('用户现在改喝气泡水了', [{ subject: '用户', attribute: '饮品偏好', value: '气泡水' }], { topicTags: ['偏好'] }));

  // 重建前：L3 的 L2 来源内容已变 → L3 fail-closed（不得与任何 L2 版本混合注入）
  const mid = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' });
  assert.equal(mid.objects.length, 0, 'L2 输入变化期间 L3 阻断');

  // 重建：L2 新版本 + L3 新版本原子激活（同事务），旧 L3 retired
  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const l3v2 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects;
  assert.equal(l3v2.length, 1);
  assert.notEqual(l3v1.sourceSetHash, l3v2[0].sourceSetHash, 'L2 内容版本（outputHash）变化传导进 L3 来源摘要');
  // outputHash 可以不变：画像的规范化内容（引用哪些场景、各多少事实）未变——版本更替由 sourceSetHash 驱动（I14）
  assert.equal(r.retired.filter((k) => k.includes(':L3:')).length, 1, '旧 L3 retired');
  // 无双活跃：同 logical_key 只有一个 active 行
  const dup = kernel.db.prepare(
    `SELECT COUNT(*) AS c FROM derived_objects WHERE logical_key = ? AND status = 'active'`).get(l3v2[0].logicalKey).c;
  assert.equal(dup, 1);

  await kernel.close();
  await cleanup(root);
});

/* ── T09：跨域派生默认拒绝 ── */

test('T09 · 跨域隔离：两域各自聚合成画像，来源零跨域引用', async () => {
  const { kernel, root } = await boot();
  await seedTwoScenarios(kernel, { domainId: 'demo' });
  await seedTwoScenarios(kernel, { domainId: 'other', sessionId: 'other:s1' });

  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo', 'other'] });
  assert.equal(r.activated.filter((k) => k.includes(':L3:')).length, 2, '每域一个画像');

  for (const domainId of ['demo', 'other']) {
    const p = kernel.memory.cognitive.inspect({ domainId, layer: 'L3' }).objects[0];
    assert.ok(p, `${domainId} 有画像`);
    // 来源必须全是本域的 L2（AD-03：默认拒绝跨域聚合；I13：单域归属）
    const l2Ids = kernel.db.prepare(
      `SELECT id FROM derived_objects WHERE domain_id = ? AND layer = 'L2' AND status = 'active'`).all(domainId).map((x) => x.id);
    assert.ok(p.sources.every((s) => l2Ids.includes(s)), '画像来源全部域内');
  }

  await kernel.close();
  await cleanup(root);
});

/* ── T20：R_v 变化 → 旧派生失效（闭包递归） ── */

test('T20 · R_v 纪律跨层：L2 的 rule_version 被篡改 → L3 经来源闭包递归失效', async () => {
  const { kernel, root } = await boot();
  await seedTwoScenarios(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects.length, 1);

  // 模拟"规则升级未重建"：只篡改 L2 层
  kernel.db.prepare(`UPDATE derived_objects SET rule_version = 'cog-rules/0.9' WHERE layer = 'L2'`).run();
  const l3 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' });
  assert.equal(l3.objects.length, 0, 'L2 R_v 不匹配 → L2 失效 → L3 递归失效（R-164-1 闭包）');
  assert.equal(l3.staleCount, 1);

  await kernel.close();
  await cleanup(root);
});

/* ── AR-06：L3-floor 硬下限 ── */

test('AR-06 · L3-floor 硬下限：全 normal 来源、floor=sensitive → 画像 sensitive（L2 不受影响）', async () => {
  const { kernel, root } = await boot({ floor: 'sensitive' });
  await seedTwoScenarios(kernel);   // 全部 normal
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });

  const l2 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' }).objects;
  assert.ok(l2.every((o) => o.sensitivity === 'normal'), 'floor 只作用于 L3');
  const p = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects[0];
  assert.equal(p.sensitivity, 'sensitive', 'AR-06：硬下限参与取大，无例外通道');

  // 单调性反向验证：来源抬升 → 画像不低于来源最高档
  await kernel.remember(candidate('用户的收入细节别记录', [{ subject: '用户', attribute: '财务', value: '隐私' }], { topicTags: ['偏好'], sensitivity: 'restricted' }));
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const p2 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects[0];
  assert.equal(p2.sensitivity, 'restricted', '来源最高档 > floor → 取来源（只升不降）');

  await kernel.close();
  await cleanup(root);
});

test('AR-06 · floor 未定值（null）→ L3 不生产（fail-closed，l3Skipped）', async () => {
  const { kernel, root } = await boot({ floor: null });
  await seedTwoScenarios(kernel);
  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(r.l3Skipped, true, '无隐私下限就不产画像（r3 冻结的实施限制）');
  assert.equal(kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L3' }).objects.length, 0);
  assert.equal(kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' }).objects.length, 2, 'L2 照常');

  await kernel.close();
  await cleanup(root);
});
