import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseManifest } from '../scripts/release-manifest.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/sync-to-dsh.mjs', import.meta.url));

test('发布清单：支持换行差异和含空格路径，重复路径、错行和无整包指纹须拒绝', () => {
  const hex = 'f'.repeat(64);
  const entry = hex + '  docs/中文 whole-archive 示例.md';
  const whole = '1'.repeat(64) + '  (whole-archive)';
  const valid = parseManifest('\uFEFF' + entry + '\r\n' + whole + '\r\n');
  assert.deepEqual([...valid.expected], [['docs/中文 whole-archive 示例.md', hex]]);
  assert.equal(valid.wholeHash, '1'.repeat(64));
  for (const lines of [
    [], [whole], [entry], [entry, entry, whole], [entry, 'malformed', whole],
    [entry, whole, whole], [entry, whole, entry], [entry, whole + ' trailing'],
  ]) assert.throws(() => parseManifest(lines.join('\n')));
});

async function temporaryPlugin(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sync-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const dir = path.join(base, '插件 副本');
  const sync = (...args) => run(process.execPath, [script, ...args], {
    cwd: base, env: { ...process.env, DSH_HOME: base, DSH_PLUGIN_DIR: dir },
  });
  return { base, dir, sync };
}

test('发布检查：缺少目录、文件或文件内容不一致时非零退出，检查本身不修复', async (t) => {
  const { dir, sync } = await temporaryPlugin(t);
  await assert.rejects(sync('--check'), { code: 1 });
  await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
  await sync('--stage', dir);
  await sync('--check');
  const changed = path.join(dir, 'src', 'kernel.js');
  const missing = path.join(dir, 'lib', 'index.js');
  await fs.writeFile(changed, 'older version');
  await fs.rename(missing, missing + '.previous');
  await assert.rejects(sync('--check'), (e) =>
    e.code === 1 && e.stdout.includes('kernel.js') && e.stdout.includes('index.js'));
  assert.equal(await fs.readFile(changed, 'utf8'), 'older version');
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
  await sync();
  await sync('--check');
  assert.deepEqual(await fs.readFile(missing), await fs.readFile(missing + '.previous'));
});

test('同步参数：选项拼写错误、冲突或缺值时不进入写入分支', async (t) => {
  const { base, dir, sync } = await temporaryPlugin(t);
  for (const args of [['--chek'], ['--stage'], ['--stage', '--check'], ['--check', '--stage', dir]]) {
    await assert.rejects(sync(...args), { code: 2 });
  }
  assert.deepEqual(await fs.readdir(base), []);
});
