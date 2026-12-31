/**
 * 【R-164.2 · 认知派生层 MVP】L2 场景派生 —— docs/R-164-RFC.md（Frozen r8）实现。
 *
 * 六条冻结决策的落地姿态：
 *   AD-01 纯函数全量重算：本模块没有 derivation 账本——F(S_live, R_v, G_v) 每次从
 *         存活来源全量算，SQLite 派生数据可整体清空重建（T06）。不持久化 ≠ 不留审计
 *         （AD-02）：重建事件走 audit。
 *   AD-06 确定性闭环禁 LLM：F() 内只有阈值/计数/分组/聚合——同一输入跑两遍
 *         output_hash 必须相同（T15 前提）。LLM 候选进不了这里。
 *   AD-03/04 跨域 fail-closed：派生按域内分组，单域来源产单域对象（I13）——
 *         跨域来源不聚合，无隐式跨域通道。
 *   AD-05 G_v 版本化：每次重建捕获 G_v 快照，激活前复核（§7.4）；读取时
 *         governance_version 不匹配当前值 → fail-closed 报 stale（§6.3 读取阻断）。
 *
 * 复用锚点（R-164.1①）：derived-from 边进 entry_links（type='derived-from',
 * source='cognitive'）——forget 对称删自动覆盖（forget.js:222）、rebuild 重灌有先例
 * （rebuild.js:61）、检索扩展被 type 白名单挡在门外（retrieve.js:161）。
 *
 * 状态机（§7.3，三态）：active / stale / retired。重建激活 = staging（事务内）→
 * active，旧版本 → retired；本模块**不实现 stale → active 捷径**——来源集合或治理
 * 变化的对象一律重算出新版本（T29 的失败分支在这里根本走不到）。
 */
import { randomUUID } from 'node:crypto';

import { subjectKey } from '../pure/normalize.js';
import { rowToEntry } from './entry.js';
import { canonicalJson, sha256Hex, governanceVersion, captureGv, gvStillValid, sourceSetHash } from './governance.js';

/**
 * R_v：不可变规则定义快照标识（§4.7）。
 * 1.1（R-164.3）：L2 分组键加入话题维度（subjectKey × topicTag）；新增 L3 聚合规则与 AR-06 层下限。
 * 1.2（外审 P1-01 修复）：R_v 从静态常量升级为【规则代码版本 + 参数指纹】——
 *   cognitive.l2.minEntries / l3.floor / l3.minScenarios 属规则定义参数（§4.4/§4.7 裁定：
 *   归 R_v 不归 G_v），任何热改都会改变 currentRuleVersion(cfg) → 旧派生对象经 I14
 *   全量失效 → 下次重建按新参数换版本。"开发者记得升版本"不再是正确性依赖。
 */
// 1.3：按独立条目计数，话题与来源参与失效，派生关系和访问范围在读取时复核。
export const RULE_CODE = 'cog-rules/1.3';
/** 兼容导出：规则代码版本（不含参数指纹）。row.rule_version 一律用 currentRuleVersion。 */
export const RULE_VERSION = RULE_CODE;

/** 当前生效的 R_v：规则代码版本 + 确定性规则参数指纹（热改参数 → 指纹变 → 全量失效）。 */
export function currentRuleVersion(cfg) {
  const params = {
    l2: { minEntries: cfg?.cognitive?.l2?.minEntries ?? 3 },
    l3: {
      floor: cfg?.cognitive?.l3?.floor ?? null,
      minScenarios: cfg?.cognitive?.l3?.minScenarios ?? 2,
    },
  };
  return `${RULE_CODE}:${sha256Hex(canonicalJson(params))}`;
}

const DERIVED_EDGE_TYPE = 'derived-from';
const DERIVED_EDGE_SOURCE = 'cognitive';

/** 敏感度档位序（AR-01/02 单调基底，§6.2）。 */
const SENSITIVITY_RANK = { normal: 0, sensitive: 1, restricted: 2 };
const SOURCE_LEVEL = new Map([['normal', 0], ['sensitive', 1], ['restricted', 2], ['shared', 1], ['private', 2]]);

/** AR-05 兜底 + AR-01/02 单调继承：派生敏感度 = 来源最高档（L2 无层下限，L3-floor 是 R-164.3 的事）。 */
function inheritSensitivity(sensitivities) {
  let rank = 0;
  for (const s of sensitivities) rank = Math.max(rank, SOURCE_LEVEL.get(s) ?? 2);
  return Object.keys(SENSITIVITY_RANK).find((k) => SENSITIVITY_RANK[k] === rank) ?? 'normal';
}

/**
 * F() · L2 场景派生规则 v1.1（确定性，无 LLM）：
 * 同域内存活 L1 按（subjectKey × topicTag）分组；组内事实数 ≥ minEntries → 产出一个场景对象。
 * 话题维度让同一主题的事实按场景分桶——同一 subject 跨 ≥2 个场景才可能聚合出 L3 画像。
 * 规则/阈值任何调整 = 升 RULE_VERSION（旧派生对象经 I14 失效）。
 */
function buildScenariosPure({ rows, minEntries, now }) {
  const groups = new Map();   // `sk\u0000tag` → sources[]
  for (const r of rows) {
    const sk = subjectKey(r.subject);
    if (!sk) continue;
    const tags = r.topicTags?.length ? [...new Set(r.topicTags)].sort() : [''];
    for (const tag of tags) {
      const key = `${sk}\u0000${tag}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
  }

  const out = [];
  for (const [key, sources] of groups) {
    const distinct = new Map(sources.map((s) => [s.id, s]));
    if (distinct.size < minEntries) continue;
    // 确定性排序：一切集合先排稳定序，再进 payload / hash（T15：不依赖插入顺序）
    sources.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const [sk, tag] = key.split('\u0000');
    const payload = {
      layer: 'L2',
      subject: sources[0].subject,
      subjectKey: sk,
      topicTag: tag,
      facts: sources.map((s) => ({ id: s.id, attribute: s.attribute, value: s.value })),
      topicTags: [...new Set(sources.flatMap((s) => s.topicTags))].sort(),
      factCount: sources.length,
    };
    out.push({
      logicalKey: `L2:${sk}:${tag}`,
      payload,
      sources: [...distinct.keys()].sort(),
      sensitivity: inheritSensitivity(sources.map((s) => s.sensitivity)),
      // confidence：确定性描述指标（来源数量 / 信任后验均值），不参与准入（§4.5）
      confidence: Math.min(1, distinct.size / (minEntries * 2)) *
        ([...distinct.values()].reduce((acc, s) => acc + 1 / (1 + Math.exp(-s.trustPosterior)), 0) / distinct.size),
      computedAt: now,
    });
  }
  // 输出集合也排稳定序（同输入 → 同输出顺序）
  out.sort((a, b) => (a.logicalKey < b.logicalKey ? -1 : a.logicalKey > b.logicalKey ? 1 : 0));
  return out;
}

/**
 * F() · L3 Persona 聚合规则 v1.1（确定性，无 LLM）：
 * 同一（域 × subjectKey）下 ≥ minScenarios 个有效 L2 场景 → 聚合出一个画像对象。
 * AR-06：L3-floor 是**硬下限、无例外**（r4 冻结）——敏感度 = max(各 L2 敏感度, floor)。
 * floor 为 null（隐私评估未定值）时上层直接跳过 L3（fail-closed：没有隐私下限就不产画像）。
 */
function buildPersonasPure({ scenarios, minScenarios, floor, now }) {
  const groups = new Map();   // subjectKey → L2 场景[]
  for (const sc of scenarios) {
    if (!sc.subjectKey) continue;
    if (!groups.has(sc.subjectKey)) groups.set(sc.subjectKey, []);
    groups.get(sc.subjectKey).push(sc);
  }

  const out = [];
  for (const [sk, scs] of groups) {
    if (scs.length < minScenarios) continue;
    scs.sort((a, b) => (a.logicalKey < b.logicalKey ? -1 : a.logicalKey > b.logicalKey ? 1 : 0));
    const payload = {
      layer: 'L3',
      subject: scs[0].subject,
      subjectKey: sk,
      // 引用 L2 的**逻辑键**而非 ULID（§4.2.1：outputHash 不含随机存储 ID）
      scenarios: scs.map((s) => ({ logicalKey: s.logicalKey, subjectKey: sk, factCount: s.factCount })),
      scenarioCount: scs.length,
    };
    out.push({
      logicalKey: `L3:${sk}`,
      payload,
      sources: scs.map((s) => s.id),
      // AR-06 硬下限：floor 参与取大（与来源敏感度同一位阶，无例外通道）
      sensitivity: inheritSensitivity([...scs.map((s) => s.sensitivity), floor]),
      confidence: Math.min(1, scs.length / (minScenarios * 2)) *
        (scs.reduce((acc, s) => acc + s.confidence, 0) / scs.length),
      computedAt: now,
    });
  }
  out.sort((a, b) => (a.logicalKey < b.logicalKey ? -1 : a.logicalKey > b.logicalKey ? 1 : 0));
  return out;
}

/**
 * 认知派生子系统。deps 全部显式注入（与 access-gate 同风格，不私持内核引用）。
 */
export function createCognitive({ db, cfg, audit, domains, gate, security }) {
  const now = () => Date.now();
  const transcriptById = db.prepare('SELECT session_id, domain_id FROM transcript WHERE id = ?');
  const sourceById = db.prepare('SELECT * FROM entries WHERE id = ?');
  const objectById = db.prepare('SELECT * FROM derived_objects WHERE id = ?');
  const edges = db.prepare(`SELECT linked_id FROM entry_links WHERE entry_id = ?
    AND type = 'derived-from' AND source = 'cognitive' ORDER BY linked_id`);

  function resolveMessage(mid, sessionId, domainId) {
    const id = Number(mid);
    const row = Number.isSafeInteger(id) && id > 0 && String(id) === String(mid) ? transcriptById.get(id) : null;
    return { messageId: mid, found: !!row, sessionMatched: !!row && row.session_id === sessionId,
      domainMatched: !!row && row.domain_id === domainId };
  }

  // 派生和读取复用同一证据判定，避免 L0 被清理后已有画像继续作为有效结果返回。
  function liveSource(row, domainId) {
    if (!row || row.domain_id !== domainId || row.cold || row.archived_topic || row.superseded_by != null) return false;
    const entry = rowToEntry(row);
    const p = entry.provenance;
    if (!Array.isArray(p?.message_ids) || typeof p.session_id !== 'string') return false;
    if (!SOURCE_LEVEL.has(entry.sensitivity)) return false;
    if (security && !security.verifyEntrySignature(entry, (id) => domains.get(id))) return false;
    if (!p.message_ids.length) return !!(entry.source_ref?.adapter_id && entry.source_ref?.locator);
    if (!p.session_id) return false;
    return p.message_ids.every((mid) => {
      const r = resolveMessage(mid, p.session_id, domainId);
      return r.sessionMatched && r.domainMatched;
    });
  }

  function sourcesIntact(id, sourceIds) {
    if (!Array.isArray(sourceIds) || !sourceIds.length || !sourceIds.every((v) => typeof v === 'string')) return false;
    const actual = edges.all(id);
    return actual.length === sourceIds.length && actual.every((item, i) => item.linked_id === sourceIds[i]);
  }

  /** 单个来源条目的内容版本哈希（§4.6：来源内容修改必须反映进 sourceSetHash）。 */
  function sourceContentHash(row) {
    const entry = rowToEntry(row);
    return sha256Hex(canonicalJson({
      domain: row.domain_id, text: row.text, triples: entry.triples, topicTags: entry.topic_tags,
      sensitivity: row.sensitivity, provenance: entry.provenance, source: entry.source_ref,
      superseded_by: row.superseded_by, cold: row.cold, archived: row.archived_topic,
    }));
  }

  /**
   * 读存活来源（L1 证据层）：单域、非冷、未被取代 + **证据链准入**（P1-02 修复，
   * R-164-1 Provenance Completeness）：provenance 可解析，且 message_ids 非空时必须
   * 全部能在 transcript（L0 原话层）按 id + session 解析回链——解析不了 fail-closed
   * 排除出 S_live（孤证不参与派生）。message_ids 为空 = manual 直写语义（sourceRef 背书），合法。
   */
  function readLiveSources(domainId) {
    return db.prepare(`SELECT * FROM entries WHERE domain_id = ? AND cold = 0
      AND archived_topic = 0 AND superseded_by IS NULL`).all(domainId).filter((r) => liveSource(r, domainId));
  }

  /** 把 entry 行展平成 F() 输入（一行一事实：多 triple 拆多行，与 write.js 落库对偶）。 */
  function flattenToSources(rows) {
    const out = [];
    for (const r of rows) {
      let triples;
      try { triples = JSON.parse(r.triples); } catch { triples = []; }
      let tags;
      try { tags = JSON.parse(r.topic_tags); } catch { tags = []; }
      const list = Array.isArray(triples) && triples.length
        ? triples
        : [{ subject: null, attribute: null, value: null }];
      for (const t of list) {
        out.push({
          id: r.id, domainId: r.domain_id, text: r.text,
          subject: t?.subject ?? null, attribute: t?.attribute ?? null, value: t?.value ?? null,
          topicTags: Array.isArray(tags) ? tags : [],
          sensitivity: r.sensitivity ?? 'normal',
          trustPosterior: r.trust_posterior_logit ?? 0,
          supersededBy: r.superseded_by, cold: r.cold,
        });
      }
    }
    return out;
  }

  /**
   * 全量重建（AD-01）。域列表显式给（不隐式全域）。
   * 激活前复核 G_v（§7.4）：不等 → 丢弃本次结果抛 { code:'gv-changed' }，调用方重试。
   */
  async function runRebuild({ domainIds, now: at } = {}, fromScratch = false) {
    // 阈值/下限每次 rebuild 现读（config 注册为 hot）；R_v 含参数指纹——热改即全量失效（P1-01 修复）
    const rv = currentRuleVersion(cfg);
    const minEntries = cfg.cognitive?.l2?.minEntries ?? 3;
    const l3Floor = cfg.cognitive?.l3?.floor ?? null;
    const l3MinScenarios = cfg.cognitive?.l3?.minScenarios ?? 2;
    if (domainIds !== undefined && !Array.isArray(domainIds)) throw new TypeError('domainIds must be an array');
    const domains = domainIds ? [...new Set(domainIds)] : db.prepare(
      'SELECT domain_id FROM entries UNION SELECT domain_id FROM derived_objects').all().map((r) => r.domain_id);
    if (![minEntries, l3MinScenarios].every((n) => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError('cognitive: minEntries 和 minScenarios 必须是正整数');
    }
    if (!domains.length) return { domains: [], activated: [], kept: [], retired: [], gvChanged: false };
    const gv = captureGv(cfg);
    const ts = at ?? now();
    const computed = [];

    for (const domainId of domains.sort()) {
      const rawRows = readLiveSources(domainId);
      // 内容哈希必须从**原始行**算（§4.6）——展平对象会丢 triples/superseded_by 字段，
      // 导致重建期与读取期的 sourceSetHash 必然不一致（真踩过的坑，别改回去）。
      const hashById = new Map(rawRows.map((r) => [r.id, sourceContentHash(r)]));
      const sources = flattenToSources(rawRows);
      const scenarios = buildScenariosPure({ rows: sources, minEntries, now: ts });
      for (const sc of scenarios) {
        computed.push({
          domainId,
          logicalKey: `${domainId}:${sc.logicalKey}`,
          sources: sc.sources,
          sourceSetHash: sourceSetHash(sc.sources.map((id) => ({ id, contentHash: hashById.get(id) }))),
          sensitivity: sc.sensitivity,
          confidence: Math.round(sc.confidence * 1000) / 1000,
          outputHash: `sha256:${sha256Hex(canonicalJson(sc.payload))}`,   // payload 无 ULID/时间戳（§4.2.1）
          payload: sc.payload,
        });
      }
    }

    // ── 激活前复核（§7.4）：计算完成到激活之间输入变了就丢弃 ──
    if (!gvStillValid(gv, cfg)) {
      await audit?.write?.('cognitive-rebuild-discarded', { reason: 'gv-changed', domains });
      const err = new Error('governance version changed during rebuild');
      err.code = 'gv-changed';
      throw err;
    }

    const result = { domains, activated: [], kept: [], retired: [], gvChanged: false };
    // 版本替代（§7.3）：前代无论是 active 还是 stale（读取期物化的失效态），替换时一律 retired——
    // 只查 active 会把 stale 前代永远吊在中间态（真踩过的坑）。
    const getPredecessor = db.prepare(`SELECT * FROM derived_objects WHERE logical_key = ? AND status != 'retired'`);
    const ins = db.prepare(`INSERT INTO derived_objects
      (id, logical_key, layer, domain_id, rule_version, governance_version, source_set_hash,
       output_hash, sources, confidence, sensitivity, status, payload, created_at, superseded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`);
    const retire = db.prepare(`UPDATE derived_objects SET status = 'retired', superseded_by = ? WHERE id = ?`);
    const markStale = db.prepare(`UPDATE derived_objects SET status = 'stale' WHERE id = ? AND status = 'active'`);
    const delEdges = db.prepare(`DELETE FROM entry_links WHERE entry_id = ? AND type = '${DERIVED_EDGE_TYPE}' AND source = '${DERIVED_EDGE_SOURCE}'`);
    // L2 退役时清理反向边（L3→L2 的边 linked_id=L2id），不留悬垂
    const delReverseEdges = db.prepare(`DELETE FROM entry_links WHERE linked_id = ? AND type = '${DERIVED_EDGE_TYPE}' AND source = '${DERIVED_EDGE_SOURCE}'`);
    const insEdge = db.prepare(`INSERT INTO entry_links(entry_id, linked_id, type, source, created_at)
                                VALUES (?, ?, '${DERIVED_EDGE_TYPE}', '${DERIVED_EDGE_SOURCE}', ?)
                                ON CONFLICT(entry_id, linked_id, type, source) DO NOTHING`);

    const activatedKeys = new Set();   // 本轮有效键（kept + 新激活，L2 与 L3 都算）——孤儿清扫的豁免集
    /** 激活一个派生对象（staging → active），返回新 id；前代 retire。layer 参数化以支持 L2/L3。 */
    function activate(c, layer) {
      activatedKeys.add(c.logicalKey);
      const existing = getPredecessor.get(c.logicalKey);
      const ids = [...c.sources].sort();
      // 逻辑摘要相同还要检查本代物理来源与边；L2 替代后 L3 不能沿用失效 ID。
      if (existing?.status === 'active' && existing.layer === layer && existing.domain_id === c.domainId
        && existing.output_hash === c.outputHash && existing.payload === JSON.stringify(c.payload)
        && existing.source_set_hash === c.sourceSetHash && existing.sources === JSON.stringify(ids)
        && existing.sensitivity === c.sensitivity && existing.rule_version === rv
        && existing.governance_version === gv.version && sourcesIntact(existing.id, ids)) {
        result.kept.push(c.logicalKey);
        if (existing.confidence !== c.confidence) {
          db.prepare('UPDATE derived_objects SET confidence = ? WHERE id = ?').run(c.confidence, existing.id);
        }
        return existing.id;
      }
      const id = `derived-${randomUUID()}`;
      if (existing) {                             // 版本替代：staging → active，旧版本 → retired（§7.3）
        retire.run(id, existing.id);   // 参数序：SET superseded_by = 新id WHERE id = 旧id
        delEdges.run(existing.id);
        delReverseEdges.run(existing.id);
        result.retired.push(existing.logical_key);
      }
      ins.run(id, c.logicalKey, layer, c.domainId, rv, gv.version, c.sourceSetHash,
        c.outputHash, JSON.stringify(ids), c.confidence, c.sensitivity,
        JSON.stringify(c.payload), ts);
      for (const src of ids) insEdge.run(id, src, ts);   // derived-from 边（R-164.1①）
      result.activated.push(c.logicalKey);
      return id;
    }

    db.transaction(() => {
      // 从头派生先完成计算，再在同一事务删除旧版、装入新版。失败保留完整旧代。
      if (fromScratch) {
        const dropDomain = db.prepare('DELETE FROM derived_objects WHERE domain_id = ?');
        const existing = db.prepare('SELECT id FROM derived_objects WHERE domain_id = ?');
        for (const domainId of domains) {
          for (const { id } of existing.all(domainId)) { delEdges.run(id); delReverseEdges.run(id); }
          dropDomain.run(domainId);
        }
      }
      // ── L2 场景阶段 ──
      const liveL2 = [];   // 本轮有效的 L2（kept + 新激活），L3 聚合的输入——代际一致（T24）由此保证
      for (const c of computed) {
        const id = activate(c, 'L2');
        liveL2.push({
          id, logicalKey: c.logicalKey, domainId: c.domainId,
          outputHash: c.outputHash, sensitivity: c.sensitivity,
          subject: c.payload.subject, subjectKey: c.payload.subjectKey,
          factCount: c.payload.factCount, confidence: c.confidence,
        });
      }

      // ── L3 Persona 阶段（同一事务内：L3 来源引用本轮 L2 的确切 id，无混合代际）──
      if (!Object.hasOwn(SENSITIVITY_RANK, l3Floor)) {
        // AR-06 实施限制（r3 冻结）：L3-floor 经隐私评估定值前，不生产 L3 Persona——
        // fail-closed：没有隐私下限就不产画像，跳过不是缺省放行。
        result.l3Skipped = true;
      } else {
        result.l3Skipped = false;
        const byId = new Map(liveL2.map((item) => [item.id, item]));
        for (const domainId of domains) {
          const domL2 = liveL2.filter((l) => l.domainId === domainId);   // I13：单域来源产单域画像
          const personas = buildPersonasPure({ scenarios: domL2, minScenarios: l3MinScenarios, floor: l3Floor, now: ts });
          for (const p of personas) {
            activate({
              domainId,
              logicalKey: `${domainId}:${p.logicalKey}`,
              sources: p.sources,
              // P1-03（外审）修复：摘要用 L2 的**稳定逻辑身份**（logical_key），随机存储 ID 只进
              // sources 列与实际边（§4.6 第 5 条：递归闭包——L2 outputHash 内已含其 L1 权威来源，
              // 因此 L2 逻辑键 + L2 内容哈希 = 递归展开后的确定性摘要，重建等价不再依赖 ULID）
              sourceSetHash: sourceSetHash(p.sources.map((id) => {
                const l2 = byId.get(id);
                return { id: l2.logicalKey, contentHash: l2.outputHash };
              })),
              sensitivity: p.sensitivity,
              confidence: Math.round(p.confidence * 1000) / 1000,
              outputHash: `sha256:${sha256Hex(canonicalJson(p.payload))}`,
              payload: p.payload,
            }, 'L3');
          }
        }
      }

      // P1-01 补刀：本轮 computed 未覆盖的 active 旧对象（阈值抬升等导致不再产出）——
      // 显式物化 stale，不依赖有人来读才失效（"明确退役/失效处理"）。只扫本轮域范围，
      // 不碰未参与本次 rebuild 的其他域。stale ≠ retired：前者是"规则/输入变化待重算"，
      // 后者是"被新版本替代"（§7.3 状态机）。
      const ph = domains.map(() => '?').join(',');
      const orphans = db.prepare(
        `SELECT id, logical_key FROM derived_objects WHERE status = 'active' AND domain_id IN (${ph})`)
        .all(...domains).filter((o) => !activatedKeys.has(o.logical_key));
      for (const o of orphans) markStale.run(o.id);
    })();

    await audit?.write?.('cognitive-rebuilt', {
      domains, activated: result.activated.length, kept: result.kept.length,
      retired: result.retired.length, ruleVersion: RULE_VERSION, gv: gv.version.slice(0, 18) + '…',
    });
    return result;
  }

  /**
   * 有效状态核验（fail-closed 读路径，§6.3 + I14 + R-164-1）。
   * 存储态 active ≠ 有效：以下任一不成立 → 按 stale 处理（可 materialize 落库）：
   *   ① R_v 匹配  ② G_v 匹配（AD-05 读取阻断）③ 来源集合摘要与存活来源重算一致
   *   （来源被改/被删/被取代/入冷 → 摘要必变 → 失效，T04/T05 语义）
   * L3 递归：来源是 L2 派生对象——每个来源自身必须 effectiveStatus === 'active'
   * （来源闭包完整、无环由"层只降不升"的结构保证：L3→L2→L1），L2 失效则 L3 即刻失效
   * （跨层失效传播，T24 代际一致）。
   */
  function effectiveStatus(row) {
    if (row.status !== 'active') return row.status;
    if (row.rule_version !== currentRuleVersion(cfg) || row.governance_version !== governanceVersion(cfg)) return 'stale';
    let sourceIds;
    try {
      sourceIds = JSON.parse(row.sources);
      const payload = JSON.parse(row.payload);
      if (!payload || payload.layer !== row.layer
        || 'sha256:' + sha256Hex(canonicalJson(payload)) !== row.output_hash) return 'stale';
    } catch { return 'stale'; }
    if (!sourcesIntact(row.id, sourceIds)) return 'stale';

    const items = [];
    const levels = [];
    if (row.layer === 'L3') {
      const floor = cfg.cognitive?.l3?.floor;
      if (!Object.hasOwn(SENSITIVITY_RANK, floor)) return 'stale';
      levels.push(floor);
      for (const id of sourceIds) {
        const d = objectById.get(id);
        if (d?.layer !== 'L2' || d.domain_id !== row.domain_id || effectiveStatus(d) !== 'active') return 'stale';
        items.push({ id: d.logical_key, contentHash: d.output_hash });
        levels.push(d.sensitivity);
      }
    } else if (row.layer === 'L2') {
      for (const id of sourceIds) {
        const r = sourceById.get(id);
        if (!liveSource(r, row.domain_id)) return 'stale';
        items.push({ id, contentHash: sourceContentHash(r) });
        levels.push(r.sensitivity);
      }
    } else return 'stale';
    return sourceSetHash(items) === row.source_set_hash && inheritSensitivity(levels) === row.sensitivity
      ? 'active' : 'stale';
  }

  function materializeStale(ids) {
    const upd = db.prepare(`UPDATE derived_objects SET status = 'stale' WHERE id = ? AND status = 'active'`);
    db.transaction(() => { for (const id of ids) upd.run(id); })();
  }

  /**
   * 读有效 L2（域内）：只出 effectiveStatus === 'active' 的对象。
   * I13：sessionId 必须经域路由命中同一 domainId 才能看到（跨域读走 retrieval 的 admit 链，
   * 本接口是域内检查器——主体级读取授权（§6.5.1 请求主体×来源交集）按拆解归 R-164.4。
   */
  function inspect({ domainId, layer = 'L2', limit = 50 } = {}) {
    if (!domainId) throw new TypeError('cognitive.inspect: domainId required');
    const rows = db.prepare(`
      SELECT * FROM derived_objects
      WHERE domain_id = ? AND layer = ? AND status = 'active'
      ORDER BY logical_key`).iterate(domainId, layer);
    const out = [];
    const staleIds = [];
    for (const row of rows) {
      if (out.length >= limit) break;
      const eff = effectiveStatus(row);
      if (eff !== 'active') { staleIds.push(row.id); continue; }   // 物化：真失效 ≠ 存储态
      out.push({
        id: row.id, logicalKey: row.logical_key, layer: row.layer, domainId: row.domain_id,
        ruleVersion: row.rule_version, governanceVersion: row.governance_version,
        sourceSetHash: row.source_set_hash, outputHash: row.output_hash,
        sources: JSON.parse(row.sources), confidence: row.confidence,
        sensitivity: row.sensitivity, status: eff, payload: JSON.parse(row.payload),
        createdAt: row.created_at,
      });
    }
    if (staleIds.length && !db.readonly) materializeStale(staleIds);
    return { objects: out, staleCount: staleIds.length };
  }

  /**
   * 清空派生层重算（T06 的生产形态）：derived_objects + derived-from 边整体丢弃，
   * 从存活来源重建——AD-01"派生数据可丢弃"的直接兑现。
   * 边的清理必须在删对象之前（子查询还要借 derived_objects 定位本域的派生 id）。
   */
  const rebuild = (opts) => runRebuild(opts);
  const rebuildFromScratch = (opts) => runRebuild(opts, true);

  function stats() {
    const row = db.prepare(`SELECT status, COUNT(*) AS c FROM derived_objects GROUP BY status`).all();
    const byStatus = Object.fromEntries(row.map((r) => [r.status, r.c]));
    return { ruleVersion: currentRuleVersion(cfg), governanceVersion: governanceVersion(cfg), byStatus };
  }

  /* ───────────【R-164.4】主体级读取授权（§6.5.1）+ L0 证据链（T01）────────────────── */

  // 调用前已通过 effectiveStatus。逐个核对原始条目的即时授权，读取范围取交集。
  function closureVisible(row, request) {
    const ids = JSON.parse(row.sources);
    if (row.layer === 'L3') return ids.every((id) => {
      const d = objectById.get(id);
      return d?.layer === 'L2' && d.domain_id === row.domain_id && closureVisible(d, request);
    });
    return ids.every((id) => {
      const r = sourceById.get(id);
      if (!r || r.domain_id !== row.domain_id) return false;
      const e = rowToEntry(r);
      return gate.scopeAllowed(e, domains.get(row.domain_id)) && gate.pairVisible(e, request);
    });
  }

  /**
   * 带主体授权的读取（§6.5.1 的读取侧实现）：域路由命中（I13）+ 来源闭包交集。
   * 与 inspect 的区别：inspect 是域内检查器（运维视角，不绑定主体）；
   * inspectFor 是**请求者视角**——G_v 匹配（对象级）之外再过主体级授权，
   * 两个关口缺一不可、不可互替（r7 冻结）。
   */
  function inspectFor({ sessionId, viewer = null, layer = 'L2', limit = 50 } = {}) {
    if (!sessionId || typeof sessionId !== 'string') throw new TypeError('cognitive.inspectFor: sessionId required');
    if (!domains || !gate) throw new Error('cognitive: domains/gate not injected');
    if (cfg.plugin?.blockedSessions?.includes(sessionId)) return { objects: [], denied: 0, reason: 'disabled' };
    const viewerDomain = domains.routeDomain(sessionId);
    if (!viewerDomain) return { objects: [], denied: 0, reason: 'no-domain' };
    const rows = db.prepare(`
      SELECT * FROM derived_objects
      WHERE domain_id = ? AND layer = ? AND status = 'active'
      ORDER BY logical_key`).iterate(viewerDomain.id, layer);
    const objects = [];
    let denied = 0;
    for (const row of rows) {
      if (objects.length >= limit) break;
      if (effectiveStatus(row) !== 'active') continue;                       // 对象级关口
      if (!closureVisible(row, { sessionId, viewer })) { denied += 1; continue; }        // 主体级关口（T27/T28）
      objects.push({
        id: row.id, logicalKey: row.logical_key, layer: row.layer,
        sensitivity: row.sensitivity, sources: JSON.parse(row.sources),
        payload: JSON.parse(row.payload),
      });
    }
    return { objects, denied, domainId: viewerDomain.id };
  }

  /**
   * L0→L1 证据链追溯（T01）：entry 的 provenance（session_id + message_ids）必须能
   * 在 transcript（L0 原话层）解析回原始证据。chainClosed=false 的 L1 不得作为派生输入
   * 的"可追溯证据"（Provenance Completeness 的 L0 侧检查口）。
   */
  function evidenceChain(entryId) {
    const e = db.prepare(`SELECT id, domain_id, provenance FROM entries WHERE id = ?`).get(entryId);
    if (!e) return { entryId, found: false, chainClosed: false };
    let prov;
    try { prov = JSON.parse(e.provenance); } catch { prov = null; }
    const sessionId = prov?.session_id ?? null;
    const messageIds = Array.isArray(prov?.message_ids) ? prov.message_ids : [];
    const resolved = messageIds.map((mid) => resolveMessage(mid, sessionId, e.domain_id));
    const chainClosed = !!sessionId && resolved.length > 0 && resolved.every((r) => r.sessionMatched && r.domainMatched);
    return { entryId, found: true, sessionId, messageIds, resolved, chainClosed };
  }

  return { rebuild, rebuildFromScratch, inspect, effectiveStatus, stats, inspectFor, evidenceChain, RULE_VERSION, currentRuleVersion };
}
