/**
 * 重建预检。读取、解析、旧版可见性恢复和 tombstone 校验都在替换索引前完成。
 * 只在此处信任受管日期文件。诊断仅报告文件/条目 ID，不输出记忆正文。
 */
import fs from 'node:fs/promises';
import { parsePartPath, domainIdOfPath, isColdPath } from '../pure/paths.js';
import { sha256, validateDomainId } from '../pure/normalize.js';
import { listMarkdownFiles, parseMarkdownFile } from '../storage/md.js';
import { readTombstones } from './forget.js';

const ACCESS = ['identity_scope', 'shareable', 'sensitivity', 'archived_topic'];
const SENSITIVITIES = new Set(['normal', 'private', 'shared', 'sensitive', 'restricted']);

function fail(file, reason, id = '') {
  throw new Error(`rebuild 中止：Markdown ${file} ${id} ${reason}`);
}

function checkBlock(e, file) {
  if (!Number.isFinite(e.observed_at) || !Number.isFinite(e.recorded_at)
    || !Number.isFinite(e.last_decay_at) || !Number.isFinite(e.trust_updated_at)) {
    fail(file, '时间字段无效', e.id);
  }
  if (!e.text.trim() || !Array.isArray(e.topic_tags) || e.topic_tags.some((v) => typeof v !== 'string')
    || !Array.isArray(e.evidence_links) || !Array.isArray(e.provenance.message_ids)
    || typeof e.provenance.session_id !== 'string'
    || e.triples.some((t) => ![t.subject, t.attribute, t.value].every((v) => typeof v === 'string'))) {
    fail(file, '正文、标签、证据或三元组不完整', e.id);
  }
  if (!SENSITIVITIES.has(e.sensitivity) || !['domain', 'shared_core'].includes(e.identity_scope)
    || typeof e.shareable !== 'boolean' || typeof e.archived_topic !== 'boolean') {
    fail(file, '可见性字段无效', e.id);
  }
}

export async function scanRebuildSource({ db, cfg, audit, domains }, progress = () => {}) {
  const paths = await listMarkdownFiles(cfg.storage.root);
  progress('scan', 0, paths.length);
  const { ids: tombstoned, corrupt: tombstoneCorrupt } = await readTombstones(cfg.storage.root, audit);
  const fatal = tombstoneCorrupt.filter((c) => c.fatal);
  if (fatal.length) {
    throw new Error(`tombstone 锚点异常（${fatal.length} 个）——rebuild 中止（fail-closed）：`
      + '身份冲突或无法恢复条目 ID，已遗忘数据可能复活，请人工检查 <root>/.tombstones/。'
      + ` 涉及：${fatal.map((c) => `${c.file}[${c.kind}]`).join(', ')}`);
  }

  const oldAccess = db?.prepare(`SELECT identity_scope, shareable, sensitivity, archived_topic
    FROM entries WHERE id = ? AND domain_id = ?`);
  const indexed = db?.prepare('SELECT sha256 FROM files WHERE path = ?');
  const legacyAccess = { preserved: 0, defaulted: 0 };
  const seen = new Map();
  const emptied = new Map();
  const parsedFiles = [];
  const entries = [];
  const tombstoneHits = [];
  const unknown = [];
  for (const file of paths) {
    const info = parsePartPath(file);
    if (!info) {
      unknown.push(file);
      await audit?.unknownFilePattern(file);
      continue;
    }
    const domainId = domainIdOfPath(file);
    validateDomainId(domainId);
    const domain = domains?.get(domainId);
    const cold = isColdPath(file);
    // 扫描之后文件消失是读取失败，不能用空文件替代，否则会把旧索引洗掉。
    const md = await fs.readFile(file, 'utf8');
    const list = parseMarkdownFile(md);
    const digest = sha256(md);
    if (!md.trim()) {
      const prior = indexed?.get(file);
      if (!prior) continue;
      if (prior.sha256 !== digest) emptied.set(domainId, file);
    }
    if ((md.trim() && !list.length) || list.length !== (md.match(/^##[ \t]/gm) ?? []).length) {
      // I12：新发现的纯垃圾/半截文件不能影响其余索引；原本有效的文件变坏则拒绝覆盖。
      if (!list.length && !indexed?.get(file)) {
        unknown.push(file);
        await audit?.write('rebuild-unparsed-file', { file });
        continue;
      }
      fail(file, '条目标题无法解析');
    }
    parsedFiles.push({ path: file, domainId, info, sha: digest });
    let skipped = 0;
    for (const e of list) {
      if (tombstoned.has(e.id)) { skipped++; continue; }
      if (seen.has(e.id)) fail(file, '条目 ID 重复', e.id);
      seen.set(e.id, domainId);
      e.domain_id = domainId;
      e.cold = cold;
      if (ACCESS.some((k) => !Object.hasOwn(e, k))) {
        const prior = oldAccess?.get(e.id, domainId);
        const fallback = prior ? {
          ...prior, shareable: !!prior.shareable, archived_topic: !!prior.archived_topic,
        } : {
          identity_scope: domain?.identityScope ?? 'domain',
          // 旧库和条目级元数据都缺失时，域默认值不能证明这条记忆曾允许跨会话共享。
          shareable: false,
          sensitivity: ['sensitive', 'restricted'].includes(domain?.defaultSensitivity)
            ? domain.defaultSensitivity : 'private',
          archived_topic: false,
        };
        for (const k of ACCESS) if (!Object.hasOwn(e, k)) e[k] = fallback[k];
        if (prior) legacyAccess.preserved++;
        else {
          legacyAccess.defaulted++;
          await audit?.write('rebuild-identity-defaulted', { entryId: e.id, domainId });
        }
      }
      checkBlock(e, file);
      entries.push(e);
    }
    if (skipped) tombstoneHits.push({ path: file, skipped });
  }
  // 合法迁移可留下空热分片。全域读完后，再确认旧行都能在同域找到或已明确遗忘。
  for (const [domainId, file] of emptied) {
    for (const { id } of db.prepare('SELECT id FROM entries WHERE domain_id = ?').iterate(domainId)) {
      if (seen.get(id) !== domainId && !tombstoned.has(id)) fail(file, '分片已清空且旧条目缺失', id);
    }
  }
  return { parsedFiles, entries, tombstoned, tombstoneHits, tombstoneCorrupt, legacyAccess, unknown };
}
