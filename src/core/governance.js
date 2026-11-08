/**
 * 【R-164.2 · G2】G_v 治理状态版本化 —— RFC §4.4 的 canonical JSON 内容哈希。
 *
 * 权威来源裁定（R-164.1 锚点核对③）：治理配置 = 进程内 cfg 单例——
 *   - kernel.js:212 闭包持有 cfg 引用，applyConfigPatch 原地 mutate（config-classes.js walk liveParent）
 *   - restart 类配置在补丁层拒热改 → 不存在"改了引用断"的半更新
 *   - access-gate 同步取得 = 读闭包引用，零缓存零异步传播
 *
 * 本模块只做三件事：
 *   1. canonicalJson：键排序递归规范化（G_v / sourceSetHash / outputHash 共用，RFC §4.4/§4.6）
 *   2. governanceVersion(cfg)：治理语义子树的 SHA-256（§4.4 清单 → cfg 实际子树映射）
 *   3. captureGv / gvStillValid：快照捕获 + 激活前复核（§7.4——引用相等 + 版本相等双保险）
 *
 * 铁律（RFC §4.4）：剔除时间戳不等于忽略治理语义变化——凡影响派生准入、
 * 域归属、信任、隐私或聚合风险判断的配置都必须进入规范化内容。
 */
import { createHash } from 'node:crypto';

/**
 * 治理语义子树 → cfg 实际键映射（RFC §4.4 G_v 最低组成清单的落地）：
 *   privacy        隐私敏感度规则 + 来源访问范围（ownerIds / crossSession 等读取授权策略）
 *   trust          来源信任档位
 *   security       敏感信息处理规则（验签/密钥目录等安全治理面）
 *   domainAllowlist 域归属与隔离策略（I13 的第一道闸）
 *   routing        域路由规则（跨域访问的判定输入）
 * 不入 G_v 的：plugin/storage（restart 类，改了即换库换进程）/ embedding/llm（模型面，非治理面）/
 * retrieve/dream/assemble 等行为调优面（不影响派生准入与访问判断——混入会造成无谓重算，§4.4 明令排除）。
 */
export const GOVERNANCE_SUBTREES = ['privacy', 'trust', 'security', 'domainAllowlist', 'routing'];

/** 规则启用集（G_v 职责）与规则定义（R_v 职责）的分界标记：G_v 只记"当前启用哪些规则族"。 */
export const ENABLED_RULE_FAMILIES = ['AR-01', 'AR-02', 'AR-03', 'AR-04A', 'AR-05', 'AR-06'];

/**
 * canonical JSON：递归键排序、剔除 undefined/函数、数组保序（数组序是语义的一部分）。
 * 同一逻辑输入集合不受键书写顺序影响（T15/T25 的前提）。
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

/**
 * 治理状态版本：治理语义子树 + 规则启用集 → canonical JSON → sha256:<digest>。
 * 非治理字段（UI 调优、日志级别等）不参与——治理语义不变则 G_v 不变（§4.4）。
 */
export function governanceVersion(cfg) {
  const gov = {};
  for (const key of GOVERNANCE_SUBTREES) gov[key] = cfg?.[key] ?? null;
  gov.enabledRuleFamilies = [...ENABLED_RULE_FAMILIES].sort();
  return `sha256:${sha256Hex(canonicalJson(gov))}`;
}

/**
 * 快照捕获（§7.4）：重建开始时调用。ref 是 cfg 对象引用本身——
 * 原地 mutate 架构下引用恒等，但版本可能变（G_v 是内容哈希，能感知 mutate）。
 */
export function captureGv(cfg) {
  return { version: governanceVersion(cfg), ref: cfg };
}

/**
 * 激活前复核（§7.4 变化分支）：引用仍等 + 内容哈希仍等，才允许激活。
 * 任一不等 → 丢弃本次结果、重读快照重算（T25/T27 钉子语义）。
 */
export function gvStillValid(capture, cfg) {
  return capture.ref === cfg && capture.version === governanceVersion(cfg);
}

/**
 * 来源集合摘要（§4.6）：排序、去重、纳入来源内容版本。
 * items: [{ id, contentHash }]——contentHash 用来源条目的规范化内容哈希；
 * 同一逻辑输入集合不受数据库插入顺序影响（A1-3 验收项）。
 */
export function sourceSetHash(items) {
  const seen = new Map();
  for (const it of items) {
    if (!it || typeof it.id !== 'string' || !it.id) continue;
    seen.set(it.id, typeof it.contentHash === 'string' ? it.contentHash : '');
  }
  const norm = [...seen.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id, h]) => `${id}:${h}`);
  return `sha256:${sha256Hex(canonicalJson(norm))}`;
}
