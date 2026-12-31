import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { candidate, sandbox } from '../fixtures/maintenance.js';
import { inspectStorage } from '../src/index.js';

const bin = fileURLToPath(new URL('../bin/dsh-memory.js', import.meta.url));
const check = (root) => promisify(execFile)(process.execPath, [bin, 'doctor', '--root', root]);

test('doctor：正文和敏感级别相同但来源会话变化时也要告警，报告不带会话值', async (t) => {
  const { k, root } = await sandbox(t);
  await k.remember(candidate('只允许原会话查看的空闲时间', { sensitivity: 'private' }));
  k.db.exec("UPDATE entries SET provenance = json_set(provenance, '$.session_id', 'demo:other-session')");
  const r = await inspectStorage(root);
  assert.deepEqual(r.issues.map((i) => i.code), ['entry-drift']);
  assert.doesNotMatch(JSON.stringify(r), /other-session|demo:a|空闲时间/);
  await k.rebuild();
  assert.deepEqual((await inspectStorage(root)).issues, []);
});

test('doctor：路径写错、无库和损坏库均不初始化存储，命令行失败有退出码', async (t) => {
  const { root } = await sandbox(t);
  const absent = path.join(root, '不存在的资料夹');
  await assert.rejects(check(absent), (e) =>
    e.code === 1 && JSON.parse(e.stdout).issues[0].code === 'directory-invalid' && !e.stderr);
  await assert.rejects(fs.stat(absent), { code: 'ENOENT' });
  await fs.mkdir(absent);
  assert.equal((await inspectStorage(absent)).issues[0].code, 'missing-index');
  assert.deepEqual(await fs.readdir(absent), []);
  const dbPath = path.join(absent, 'index.db');
  await fs.writeFile(dbPath, 'broken database containing private text');
  const broken = await inspectStorage(absent);
  assert.equal(broken.issues[0].code, 'index-invalid');
  assert.doesNotMatch(JSON.stringify(broken), /private text/);
  assert.equal(await fs.readFile(dbPath, 'utf8'), 'broken database containing private text');
});

test('doctor：只输出数量，已关闭的有效库、Markdown 和审计目录均保持原样', async (t) => {
  const { k, root } = await sandbox(t);
  const { entry, path: file } = await k.remember(candidate('只供本人查看的独有暗号', { sensitivity: 'private' }));
  await k.close();
  const snapshot = async () => Promise.all([fs.readFile(file), fs.readFile(path.join(root, 'index.db')),
    fs.readdir(path.join(root, 'audit'))]);
  const before = await snapshot();
  const { stdout, stderr } = await check(root);
  assert.equal(stderr, '');
  const r = JSON.parse(stdout);
  assert.equal(r.ok, true);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.source.entries, 1);
  assert.equal(r.index.entries, 1);
  assert.equal(r.writerLockPresent, false);
  for (const secret of [entry.id, entry.text, 'demo:a', path.basename(file)]) assert.ok(!stdout.includes(secret));
  assert.deepEqual(await snapshot(), before);
  await assert.rejects(fs.stat(path.join(root, 'writer.lock')), { code: 'ENOENT' });
});

test('doctor：并行写者只告警，文件、可见性和 FTS 差异能独立检出且不自动修复', async (t) => {
  const { k, root } = await sandbox(t, { singleWriter: true });
  const { path: file } = await k.remember(candidate('检验只读检测的条目'));
  const normal = await inspectStorage(root);
  assert.equal(normal.ok, true);
  assert.ok(normal.warnings.some((w) => w.code === 'writer-lock'));
  k.db.exec("DELETE FROM entries_fts; UPDATE entries SET sensitivity='private'");
  await fs.appendFile(file, '\n');
  const drift = await inspectStorage(root);
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.issues.map((i) => [i.code, i.count]),
    [['file-drift', 1], ['entry-drift', 1], ['fts-drift', 1]]);
  assert.equal(k.db.prepare('SELECT count(*) n FROM entries_fts').get().n, 0);
  await k.rebuild();
  assert.equal((await inspectStorage(root)).ok, true);
  await fs.writeFile(file, '');
  assert.equal((await inspectStorage(root)).issues[0].code, 'source-invalid');
  assert.equal(k.db.prepare('SELECT count(*) n FROM entries').get().n, 1);
});
