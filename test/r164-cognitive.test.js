/**
 * 【R-164.2】认知派生层 MVP 测试 —— L2 场景派生（docs/R-164-RFC.md Frozen r8）。
 *
 * 钉子对应（RFC §10 验收矩阵）：
 *   T02  L1→L2 派生关系完整（derived-from 边 + sources 列表 + logical_key）
 *   T04  修改 L1 → 下游正确失效（来源内容变化 → sourceSetHash 变 → 旧版本失效、重建出新版本）
 *   T05(派生侧) 删除 L1 → 不允许派生复活（来源消失 → fail-closed 报 stale，不进有效集合）
 *   T06  SQLite 派生数据清空 → 从存活来源重建正确状态（AD-01 纯函数可丢弃重建）
 *   T08  敏感度单调继承（AR-01/AR-05：任一 sensitive → sensitive；全 normal → normal）
 *   T13(前置) 治理配置变化 → G_v 变 → 旧派生对象 fail-closed 失效
 *   T15(前提) 确定性：同输入重建 → 同 output_hash，零版本churn（幂等，A1-1）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createKernel } from '../src/kernel.js';
import { defineDomain } from '../src/adapters/local-archive.js';
import { createHashEmbedder } from '../src/adapters/hash-embedder.js';
import { governanceVersion } from '../src/core/governance.js';
import { RULE_VERSION, currentRuleVersion } from '../src/core/cognitive.js';

const DIM = 32;
let seq = 0;

function candidate(text, triples, extra = {}) {
  seq += 1;
  return {
    domainId: 'demo',
    text,
    entryType: 'fact',
    topicTags: extra.topicTags ?? ['测试'],
    triples,
    sourceRef: { adapter_id: 'demo', locator: `demo:t${seq}` },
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

async function boot(overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-r164-'));
  const archive = path.join(root, 'archive');
  await fs.mkdir(archive, { recursive: true });
  const domain = defineDomain({ id: 'demo', dir: archive });
  const kernel = await createKernel({
    config: {
      ...overrides,
      storage: { root, dbPath: path.join(root, 'index.db') },
      embedding: { dim: DIM },
    },
    domains: [domain],
    embedder: createHashEmbedder(DIM),
    gitInit: false,
  });
  await kernel.init();
  return { kernel, root };
}

const cleanup = async (root) => fs.rm(root, { recursive: true, force: true });

async function seedThreeFacts(kernel, extra = {}) {
  await kernel.remember(candidate('用户喜欢喝咖啡，每天两杯', [{ subject: '用户', attribute: '偏好', value: '咖啡' }], extra));
  await kernel.remember(candidate('用户每天早上跑步三公里', [{ subject: '用户', attribute: '习惯', value: '晨跑' }], extra));
  await kernel.remember(candidate('用户在学 Rust，周末写小项目', [{ subject: '用户', attribute: '学习', value: 'Rust' }], extra));
}

/* ───────────────────── T02：L1→L2 派生关系完整 ───────────────────── */

test('T02 · L2 场景派生：三事实聚成场景，derived-from 边 + sources 完整', async () => {
  const { kernel, root } = await boot();
  await seedThreeFacts(kernel);

  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(r.activated.length, 1, '同一 subjectKey 的三条事实 → 一个 L2 场景');
  assert.equal(r.kept.length, 0);

  const { objects } = kernel.memory.cognitive.inspect({ domainId: 'demo' });
  assert.equal(objects.length, 1);
  const obj = objects[0];
  assert.equal(obj.layer, 'L2');
  assert.equal(obj.payload.subjectKey, '用户');
  assert.equal(obj.payload.factCount, 3);
  assert.equal(obj.sources.length, 3, '来源列表完整');
  assert.ok(obj.ruleVersion.startsWith(RULE_VERSION), 'R_v = 规则代码版本:参数指纹');
  assert.equal(obj.ruleVersion, currentRuleVersion(kernel.cfg));
  assert.ok(obj.governanceVersion.startsWith('sha256:'));
  assert.ok(obj.sourceSetHash.startsWith('sha256:'));
  assert.ok(obj.outputHash.startsWith('sha256:'));

  // derived-from 边进 entry_links（type/source 复用 R-164.1① 裁定），双侧可查
  const edges = kernel.db.prepare(
    `SELECT entry_id, linked_id FROM entry_links WHERE type = 'derived-from' AND source = 'cognitive'`
  ).all();
  assert.equal(edges.length, 3);
  assert.ok(edges.every((e) => e.entry_id === obj.id && obj.sources.includes(e.linked_id)));

  // 派生边不得漏进检索扩展白名单（retrieve.js:161 type IN causal/support/coexist）
  const expandable = kernel.db.prepare(
    `SELECT COUNT(*) AS c FROM entry_links WHERE type IN ('causal','support','coexist')
     AND entry_id = ?`).get(obj.id).c;
  assert.equal(expandable, 0);

  await kernel.close();
  await cleanup(root);
});

/* ── T15 前提：确定性 + 幂等（A1-1：同输入不换版本） ── */

test('T15前提 · 同输入重建零churn：output_hash 不变、不产生新版本', async () => {
  const { kernel, root } = await boot();
  await seedThreeFacts(kernel);

  const first = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const v1 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];

  const second = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(second.activated.length, 0, '幂等：不激活新版本');
  assert.equal(second.retired.length, 0);
  assert.equal(second.kept.length, 1);

  const v2 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];
  assert.equal(v1.id, v2.id, '存储身份不变');
  assert.equal(v1.outputHash, v2.outputHash, '内容确定性：同输入同摘要');

  // 输入集合顺序无关性（§4.6）：重建两次中间不动数据——上面已验；再验 hash 与来源插入序无关
  // （三条事实按 seq 顺序写入，rebuild 内部强制排序——单次结果即可断言稳定性）
  await kernel.close();
  await cleanup(root);
});

/* ── T04：修改 L1 → 下游失效 + 重建出新版本 ── */

test('T04 · 来源修改：旧版本失效，重建产出新 source_set_hash 的新版本', async () => {
  const { kernel, root } = await boot();
  await seedThreeFacts(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const v1 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];

  // 修改一条来源：同 subject/attribute 写入新值 → 走 update 取代管线（superseded_by）
  await kernel.remember(candidate('用户现在喜欢喝茶了，咖啡戒了', [{ subject: '用户', attribute: '偏好', value: '茶' }]));

  // 取代后：旧来源 superseded → 有效集合 fail-closed（存储态 active 但实际无效）
  const afterEdit = kernel.memory.cognitive.inspect({ domainId: 'demo' });
  assert.equal(afterEdit.objects.length, 0, '来源被取代 → 旧场景不得继续作为有效认知（fail-closed）');

  // 重建：新来源集合 → 新 source_set_hash → 新版本激活，旧版本 retired（§7.3 版本替代）
  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(r.activated.length, 1);
  assert.equal(r.retired.length, 1);
  const v2 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];
  assert.notEqual(v1.outputHash, v2.outputHash);
  assert.notEqual(v1.sourceSetHash, v2.sourceSetHash, '来源内容变化必须反映进摘要（§4.6）');
  assert.equal(v2.payload.facts.find((f) => f.attribute === '偏好').value, '茶');

  await kernel.close();
  await cleanup(root);
});

/* ── T05 派生侧：删除 L1 → 不复活 ── */

test('T05派生侧 · 来源被 forget 后：场景 fail-closed 失效，不进有效集合', async () => {
  const { kernel, root } = await boot();
  await seedThreeFacts(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const v1 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];

  await kernel.lifecycle.forget(v1.sources[0], { confirmId: v1.sources[0] });   // forget 铁律：confirmId 必须等于 entryId

  const { objects } = kernel.memory.cognitive.inspect({ domainId: 'demo' });
  assert.equal(objects.length, 0, '来源被删 → 场景不得作为有效认知注入（不因仍在存储中而有效）');

  // 重建后：剩余两事实 < minEntries=3 → 场景退役而不是带着残缺来源继续活着
  const r = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(r.activated.length, 0, '来源不足阈值 → 不产出新版本（重建恢复正确状态，不是历史对象）');

  await kernel.close();
  await cleanup(root);
});

/* ── T06：SQLite 派生数据清空 → 重建正确状态 ── */

test('T06 · 清空派生层（对象+边）→ rebuildFromScratch 恢复等价状态', async () => {
  const { kernel, root } = await boot();
  await seedThreeFacts(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const v1 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];

  // 模拟"SQLite 派生数据全丢"：清对象表 + 清 cognitive 边
  kernel.db.exec(`DELETE FROM derived_objects`);
  kernel.db.exec(`DELETE FROM entry_links WHERE type = 'derived-from' AND source = 'cognitive'`);
  assert.equal(kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects.length, 0);

  const r = await kernel.memory.cognitive.rebuildFromScratch({ domainIds: ['demo'] });
  assert.equal(r.activated.length, 1);
  const v2 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];

  // 存储身份可以是新的（ULID 不入确定性承诺），但逻辑身份与内容摘要必须一致
  assert.notEqual(v1.id, v2.id);
  assert.equal(v1.logicalKey, v2.logicalKey, '逻辑身份稳定（§4.2.1）');
  assert.equal(v1.outputHash, v2.outputHash, '确定性重建：同存活来源 → 同输出摘要');
  assert.equal(v1.sourceSetHash, v2.sourceSetHash);
  const edges = kernel.db.prepare(
    `SELECT COUNT(*) AS c FROM entry_links WHERE type = 'derived-from' AND source = 'cognitive'`).all();
  assert.equal(edges[0].c, 3, '派生边随重建恢复');

  await kernel.close();
  await cleanup(root);
});

/* ── T08：敏感度单调继承（AR-01/AR-05） ── */

test('T08 · 敏感度单调：任一 sensitive 来源 → 场景 sensitive；全 normal → normal', async () => {
  const { kernel, root } = await boot();

  // 全 normal → normal（AR-05 兜底 = 来源最高敏感度）
  await seedThreeFacts(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  let obj = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];
  assert.equal(obj.sensitivity, 'normal');

  // 混入一条 sensitive（同 subjectKey 追加第四条事实）→ AR-01 抬升
  await kernel.remember(candidate('用户的健康状况属于隐私，别外传', [{ subject: '用户', attribute: '健康', value: '隐私事项' }], { sensitivity: 'sensitive' }));
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  obj = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];
  assert.equal(obj.sensitivity, 'sensitive', 'AR-01：任一来源 sensitive → 派生 sensitive（只升不降）');

  await kernel.close();
  await cleanup(root);
});

/* ── T13 前置：治理配置变化 → G_v 变 → 旧对象 fail-closed ── */

test('T13前置 · 治理补丁后：G_v 变化，旧派生对象在读取时 fail-closed 失效', async () => {
  const { kernel, root } = await boot();
  await seedThreeFacts(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const v1 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];

  // 治理语义变更（隐私子树）：G_v 必须变
  const gvBefore = governanceVersion(kernel.cfg);
  kernel.health.applyConfigPatch({ privacy: { crossSessionSensitivity: true } });
  const gvAfter = governanceVersion(kernel.cfg);
  assert.notEqual(gvBefore, gvAfter, '治理语义变更 → G_v 变（§4.4）');

  // 旧派生对象带着旧 G_v → 读取时 fail-closed（AD-05 同步阻断，不依赖后台任务）
  const { objects, staleCount } = kernel.memory.cognitive.inspect({ domainId: 'demo' });
  assert.equal(objects.length, 0, 'G_v 不匹配 → 不得注入');
  assert.equal(staleCount, 1, '失效被物化为 stale 态');

  // 重建后在新 G_v 下重新激活
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const v2 = kernel.memory.cognitive.inspect({ domainId: 'demo' }).objects[0];
  assert.equal(v2.governanceVersion, gvAfter);
  assert.equal(v2.logicalKey, v1.logicalKey, '逻辑身份跨治理版本稳定');

  // 非治理字段变更不得动 G_v（§4.4：混入会造成无谓重算）
  const gvStable = governanceVersion(kernel.cfg);
  kernel.health.applyConfigPatch({ retrieve: { limit: (kernel.cfg.retrieve?.limit ?? 10) + 1 } });
  assert.equal(governanceVersion(kernel.cfg), gvStable, '行为调优面不进 G_v');

  await kernel.close();
  await cleanup(root);
});

/* ── 规则版本纪律（§4.7：R_v 变化 → I14 失效） ── */

test('R_v 纪律 · rule_version 被篡改（模拟规则升级未重建）→ fail-closed 失效', async () => {
  const { kernel, root } = await boot();
  await seedThreeFacts(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });

  kernel.db.prepare(`UPDATE derived_objects SET rule_version = 'cog-rules/0.9'`).run();
  const { objects } = kernel.memory.cognitive.inspect({ domainId: 'demo' });
  assert.equal(objects.length, 0, 'R_v 不匹配 → 不得注入（I14）');

  await kernel.close();
  await cleanup(root);
});
