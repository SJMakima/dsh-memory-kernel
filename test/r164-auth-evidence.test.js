/**
 * 【R-164.4】收官包测试 —— L0 证据链 + 主体级授权 + LLM 路径 A/B 隔离（RFC Frozen r8）。
 *
 * 钉子对应（RFC §10 验收矩阵）：
 *   T01  L0→L1 原始证据可追溯（provenance.message_ids → transcript 原话层解析回链）
 *   T13  LLM 路径 A provenance：确认后的 L1 保留"用户确认"独立来源类型 + 审计四元组
 *   T14  LLM 路径 B 隔离：未验证候选不进 entries、不进派生来源；确认后才证据化
 *   T26  来源访问策略收紧 → G_v 变化 → 旧派生对象在重建前即被阻断
 *   T27  多来源访问范围交集：派生对象不得获得任何来源均未授权的读取主体
 *   T28  来源读取授权撤销后，请求主体在重建完成前不得继续读取
 *   T29  stale 永不经快捷通道回 active（重激活 = 完整重建新版本）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createKernel } from '../src/kernel.js';
import { defineDomain } from '../src/adapters/local-archive.js';
import { createHashEmbedder } from '../src/adapters/hash-embedder.js';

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

async function boot(l3 = {}, writeOverrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-auth-'));
  const archive = path.join(root, 'archive');
  await fs.mkdir(archive, { recursive: true });
  const kernel = await createKernel({
    config: {
      storage: { root, dbPath: path.join(root, 'index.db') },
      embedding: { dim: DIM },
      cognitive: { l3: { floor: 'normal', minScenarios: 2, ...l3 } },
      write: { confirmGate: { enabled: true, confirmBoost: 0.2 }, ...writeOverrides },
    },
    domains: [defineDomain({ id: 'demo', dir: archive })],
    embedder: createHashEmbedder(DIM),
    gitInit: false,
  });
  await kernel.init();
  return { kernel, root };
}

const cleanup = async (root) => fs.rm(root, { recursive: true, force: true });

/* ───────────────────── T01：L0→L1 证据链 ───────────────────── */

test('T01 · 证据链：provenance.message_ids 可解析回 transcript 原话', async () => {
  const { kernel, root } = await boot();
  // L0：原话落 transcript
  await kernel.memory.appendTranscript({
    sessionId: 'demo:s1', domainId: 'demo',
    messages: [{ role: 'user', content: '我最近迷上了手冲咖啡，每周都买新豆子' }],
  });
  const trows = kernel.db.prepare(`SELECT id FROM transcript WHERE session_id = 'demo:s1'`).all();
  assert.ok(trows.length >= 1);
  const msgIds = trows.map((r) => String(r.id));

  // L1：事实引用原话 id
  await kernel.remember(candidate('用户迷上手冲咖啡', [{ subject: '用户', attribute: '爱好', value: '手冲咖啡' }], { messageIds: msgIds }));

  const chain = kernel.memory.cognitive.evidenceChain(
    kernel.db.prepare(`SELECT id FROM entries ORDER BY rowid DESC LIMIT 1`).get().id);
  assert.equal(chain.found, true);
  assert.equal(chain.sessionId, 'demo:s1');
  assert.equal(chain.chainClosed, true, 'message_ids 全部解析回 transcript 且 session 匹配');

  // 反向：编造的 message id → 链不闭合（Provenance Completeness 的 L0 侧检查口）
  await kernel.remember(candidate('无出处的孤证', [{ subject: '用户', attribute: '爱好', value: '钓鱼' }], { messageIds: ['999999'] }));
  const bad = kernel.memory.cognitive.evidenceChain(
    kernel.db.prepare(`SELECT id FROM entries ORDER BY rowid DESC LIMIT 1`).get().id);
  assert.equal(bad.chainClosed, false, '编造来源 → 链断（fail-closed 可判定）');

  await kernel.close();
  await cleanup(root);
});

/* ─────────── T13：LLM 路径 A —— 确认元数据与来源类型 ─────────── */

test('T13 · 确认证据化：四元组必填、provenance.confirm 落真相源、无来源候选拒绝', async () => {
  const { kernel, root } = await boot();

  // 直插一个带完整 provenance 的候选（测确认 API 契约，不测分类器——uncertain 路由另有测试面）
  const cand = candidate('用户对花生过敏，严重', [{ subject: '用户', attribute: '过敏', value: '花生' }]);
  kernel.db.prepare(`INSERT INTO pending_candidates(domain_id, payload, enqueued_at, expire_at, reason)
                     VALUES ('demo', ?, ?, ?, 'confirm')`)
    .run(JSON.stringify(cand), Date.now(), Date.now() + 864e5);
  const qid = kernel.db.prepare(`SELECT id FROM pending_candidates ORDER BY id DESC LIMIT 1`).get().id;

  // 缺确认元数据 → 拒（fail-closed，A2-1）
  const bad = await kernel.memory.write.confirmApprove(qid);
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'confirm-meta-required');
  assert.equal(kernel.db.prepare(`SELECT COUNT(*) c FROM pending_candidates WHERE id = ?`).get(qid).c, 1, '拒时不丢候选');

  // 带元数据确认 → 落库 + provenance.confirm（"用户确认"独立来源类型，A2-3）
  const ok = await kernel.memory.write.confirmApprove(qid, { subject: '测试员', method: 'human' });
  assert.equal(ok.ok, true);
  const prov = JSON.parse(kernel.db.prepare(`SELECT provenance FROM entries WHERE id = ?`).get(ok.result.entry.id).provenance);
  assert.equal(prov.confirm.subject, '测试员');
  assert.equal(prov.confirm.method, 'human');
  assert.ok(prov.confirm.candidateHash.startsWith('sha256:'), '候选内容规范化哈希入真相源');

  // 无 provenance 的候选 → 确认接口直接拒（A2-4：确认不能制造无来源事实）
  kernel.db.prepare(`INSERT INTO pending_candidates(domain_id, payload, enqueued_at, expire_at, reason)
                     VALUES ('demo', ?, ?, ?, 'confirm')`)
    .run(JSON.stringify({ text: '模型编的', entryType: 'fact' }), Date.now(), Date.now() + 864e5);
  const noProvId = kernel.db.prepare(`SELECT id FROM pending_candidates ORDER BY id DESC LIMIT 1`).get().id;
  const rej = await kernel.memory.write.confirmApprove(noProvId, { subject: '测试员', method: 'human' });
  assert.equal(rej.ok, false);
  assert.equal(rej.error, 'no-provenance');
  assert.equal(kernel.db.prepare(`SELECT COUNT(*) c FROM entries WHERE text = '模型编的'`).get().c, 0, '无来源候选不得入 L1');

  await kernel.close();
  await cleanup(root);
});

/* ─────────── T14：LLM 路径 B —— 未验证产物隔离 ─────────── */

test('T14 · 路径 B 隔离：未验证候选不进 entries、不进派生来源；确认后才进闭环', async () => {
  const { kernel, root } = await boot();
  // 先铺两条已验证事实（同话题）
  await kernel.remember(candidate('用户喜欢喝咖啡', [{ subject: '用户', attribute: '饮品偏好', value: '咖啡' }], { topicTags: ['偏好'] }));
  await kernel.remember(candidate('用户偏爱深夜写代码', [{ subject: '用户', attribute: '作息偏好', value: '夜猫子' }], { topicTags: ['偏好'] }));

  // 未验证候选（路径 B）：直插确认池（带 provenance，等用户裁决）
  const pend = candidate('LLM 猜的用户第三条偏好', [{ subject: '用户', attribute: '风格偏好', value: '简洁' }], { topicTags: ['偏好'] });
  kernel.db.prepare(`INSERT INTO pending_candidates(domain_id, payload, enqueued_at, expire_at, reason)
                     VALUES ('demo', ?, ?, ?, 'confirm')`)
    .run(JSON.stringify(pend), Date.now(), Date.now() + 864e5);
  assert.equal(kernel.db.prepare(`SELECT COUNT(*) c FROM entries WHERE text = 'LLM 猜的用户第三条偏好'`).get().c, 0,
    '未验证产物不在 entries（不得进入 S_live）');
  const mid = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(mid.activated.length, 0, '2 条 < minEntries=3 → 不聚合（候选未混入派生输入）');

  // 确认 → 证据化进 L1 → 闭环可见
  const qid = kernel.db.prepare(`SELECT id FROM pending_candidates ORDER BY id DESC LIMIT 1`).get().id;
  const ok = await kernel.memory.write.confirmApprove(qid, { subject: '测试员', method: 'human' });
  assert.equal(ok.ok, true);
  const fin = await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(fin.activated.filter((k) => k.includes(':L2:')).length, 1, '确认后候选成为合法 L1 证据');

  await kernel.close();
  await cleanup(root);
});

/* ── 布景：两个场景，来源分属两个会话且 private（交集测量的底座） ── */
async function seedSplitScenarios(kernel) {
  const mk = (text, triples, sessionId, sensitivity) => candidate(text, triples, { topicTags: [triples[0].attribute.includes('饮品') || triples[0].attribute.includes('作息') || triples[0].attribute.includes('风格') ? '偏好' : '日常'], sessionId, sensitivity });
  // 偏好场景：来源全来自 s1（private）
  await kernel.remember(mk('用户喜欢喝咖啡', [{ subject: '用户', attribute: '饮品偏好', value: '咖啡' }], 'demo:s1', 'private'));
  await kernel.remember(mk('用户偏爱深夜写代码', [{ subject: '用户', attribute: '作息偏好', value: '夜猫子' }], 'demo:s1', 'private'));
  await kernel.remember(mk('用户喜欢简洁回复', [{ subject: '用户', attribute: '风格偏好', value: '简洁' }], 'demo:s1', 'private'));
  // 日常场景：来源全来自 s2（private）
  await kernel.remember(mk('用户每天晨跑', [{ subject: '用户', attribute: '锻炼习惯', value: '晨跑' }], 'demo:s2', 'private'));
  await kernel.remember(mk('用户周末做饭', [{ subject: '用户', attribute: '饮食习惯', value: '做饭' }], 'demo:s2', 'private'));
  await kernel.remember(mk('用户早睡', [{ subject: '用户', attribute: '睡眠习惯', value: '早睡' }], 'demo:s2', 'private'));
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
}

/* ─────────── T27：多来源访问范围交集 ─────────── */

test('T27 · 授权交集：任一来源对请求者不可见 → 派生对象整体拒绝', async () => {
  const { kernel, root } = await boot();
  await seedSplitScenarios(kernel);

  // s1：偏好场景可见（来源全是 s1 private），日常场景不可见（s2 private）
  const s1 = kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s1', layer: 'L2' });
  assert.ok(s1.objects.some((o) => o.logicalKey.includes('偏好')), 's1 可见偏好场景');
  assert.equal(s1.denied, 1, '日常场景对 s1 不可见');
  // 画像需要两个场景 → s1 的来源闭包有不可见来源 → 拒
  const l3s1 = kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s1', layer: 'L3' });
  assert.equal(l3s1.objects.length, 0, 'L3 对 s1 拒绝（交集为空）');
  assert.equal(l3s1.denied, 1);

  // s2 镜像
  const s2 = kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s2', layer: 'L2' });
  assert.ok(s2.objects.some((o) => o.logicalKey.includes('日常')));
  assert.equal(s2.denied, 1);
  const l3s2 = kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s2', layer: 'L3' });
  assert.equal(l3s2.objects.length, 0, 'L3 对 s2 同样拒绝');
  // （交集非空的正例由 T28 的 before 断言覆盖：全 normal 时 s1 可读画像）

  await kernel.close();
  await cleanup(root);
});

/* ─────────── T26：访问策略收紧 → G_v 同步阻断 ─────────── */

test('T26 · 策略收紧：G_v 变化使旧派生对象在重建前即被阻断', async () => {
  const { kernel, root } = await boot();
  await seedTwoPlain(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  assert.equal(kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s1', layer: 'L2' }).objects.length, 2);

  // 收紧访问策略（privacy 子树 = 治理语义，进 G_v）
  kernel.health.applyConfigPatch({ privacy: { crossSessionSensitivity: false, ownerIds: ['guardian'] } });
  // 对象级关口先断（G_v 不匹配 → stale，无论主体是谁）
  const after = kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s1', layer: 'L2' });
  assert.equal(after.objects.length, 0, 'G_v 变化 → 读取阻断先于重建（AD-05 同步 fail-closed）');

  await kernel.close();
  await cleanup(root);
});

async function seedTwoPlain(kernel) {
  for (const [t, tr, tag] of [
    ['用户喜欢喝咖啡', [{ subject: '用户', attribute: '饮品偏好', value: '咖啡' }], '偏好'],
    ['用户偏爱夜写代码', [{ subject: '用户', attribute: '作息偏好', value: '夜猫子' }], '偏好'],
    ['用户喜欢简洁回复', [{ subject: '用户', attribute: '风格偏好', value: '简洁' }], '偏好'],
    ['用户每天晨跑', [{ subject: '用户', attribute: '锻炼习惯', value: '晨跑' }], '日常'],
    ['用户周末做饭', [{ subject: '用户', attribute: '饮食习惯', value: '做饭' }], '日常'],
    ['用户早睡', [{ subject: '用户', attribute: '睡眠习惯', value: '早睡' }], '日常'],
  ]) {
    await kernel.remember(candidate(t, tr, { topicTags: [tag] }));
  }
}

/* ─────────── T28：来源授权撤销 → 请求者即刻失去读取 ─────────── */

test('T28 · 授权撤销：来源可见性变化即时生效，不等重建', async () => {
  const { kernel, root } = await boot();
  await seedTwoPlain(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const before = kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s1', layer: 'L3' });
  assert.equal(before.objects.length, 1, '初始：全 normal，s1 可读画像');

  // 撤销：把日常场景的一条来源收成 s2 的 private（策略权威来源 = 条目敏感度/出身记录）
  const l2daily = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' }).objects
    .find((o) => o.logicalKey.includes('日常'));
  kernel.db.prepare(`UPDATE entries SET sensitivity = 'private', provenance = ? WHERE id = ?`)
    .run(JSON.stringify({ session_id: 'demo:s2', message_ids: [], extract_task_id: 'x', model_version: 'x', extracted_at: Date.now(), source_content_hash: '' }), l2daily.sources[0]);

  // 主体级关口即时判定：s1 的闭包交集被打破 → 画像即刻不可读（不依赖任何重建/后台任务）
  const after = kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s1', layer: 'L3' });
  assert.equal(after.objects.length, 0, '授权撤销 → 即刻阻断（T28）');
  const s2view = kernel.memory.cognitive.inspectFor({ sessionId: 'demo:s2', layer: 'L3' });
  assert.equal(s2view.objects.length, 0, 's2 也读不到：偏好场景对 s2 不可见，交集仍为空');

  await kernel.close();
  await cleanup(root);
});

/* ─────────── T29：stale 无快捷通道 ─────────── */

test('T29 · stale 重激活：只走完整重建新版本，存储态翻转也过不了有效性核验', async () => {
  const { kernel, root } = await boot();
  await seedTwoPlain(kernel);
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const l2 = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' }).objects
    .find((o) => o.logicalKey.includes('偏好'));

  // 来源被取代 → L2 物化 stale
  await kernel.remember(candidate('用户改喝气泡水', [{ subject: '用户', attribute: '饮品偏好', value: '气泡水' }], { topicTags: ['偏好'] }));
  const mid = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' });
  assert.equal(mid.objects.length, 1, '偏好场景失效（来源被取代）');

  // 恶意翻转存储态：stale → active（绕过重建的尝试）
  kernel.db.prepare(`UPDATE derived_objects SET status = 'active' WHERE logical_key = ?`).run(l2.logicalKey);
  const flipped = kernel.memory.cognitive.inspect({ domainId: 'demo', layer: 'L2' });
  assert.equal(flipped.objects.length, 1, '存储态翻转无效：来源闭包核验仍判失效（fail-closed 重验）');

  // 唯一合法路径：完整重建 → 新版本激活、旧版本 retired
  await kernel.memory.cognitive.rebuild({ domainIds: ['demo'] });
  const rows = kernel.db.prepare(`SELECT id, status FROM derived_objects WHERE logical_key = ? ORDER BY created_at`).all(l2.logicalKey);
  assert.equal(rows.filter((r) => r.status === 'active').length, 1, '只有一个 active 版本');
  assert.ok(rows.some((r) => r.status === 'retired'), '旧版本 retired，永不经快捷通道复活');

  await kernel.close();
  await cleanup(root);
});
