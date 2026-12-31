import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireWriterLock, computeRootId } from '../src/storage/root-lock.js';
import { _locks, withFileLock } from '../src/storage/lock.js';
import { createPlugin, defineDomain } from '../src/index.js';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-lock-race-'));
  const file = path.join(root, 'writer.lock');
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const stale = { rootId: await computeRootId(root), pid: 999999999, processStartTime: 1, instanceId: 'gone', acquiredAt: 2 };
  return { root, file, stale };
}

test('插件工具注册失败释放锁与数据库，半注册的回调保持禁用，修复后可重新安装', async (t) => {
  const { root, file } = await setup(t);
  const p = createPlugin({ singleWriter: true, gitInit: false, embeddingWorker: false,
    config: { storage: { root, dbPath: path.join(root, 'index.db') } }, domains: [defineDomain({ id: 'demo' })] });
  let first;
  await assert.rejects(p.setup({ registerTool(descriptor, fn) {
    if (first) throw new Error('host-registration-failed');
    first = fn;
  } }), /host-registration-failed/);
  assert.equal(p.kernel, null);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal((await first({}, {})).status, 'disabled');
  await p.setup({});
  try {
    assert.equal(p.kernel.ready, true);
    assert.equal((await first({}, {})).status, 'disabled');
  } finally { await p.kernel.close(); }
});

test('分片锁：首个任务失败不会破坏后续排队，末个任务结束才回收路径', async () => {
  const key = 'ordered-file-lock';
  const order = [];
  const hold = Promise.withResolvers();
  const first = withFileLock(key, () => { order.push(1); throw new Error('failed-first'); });
  const second = withFileLock(key, async () => { await hold.promise; order.push(2); });
  await assert.rejects(first, /failed-first/);
  assert.ok(_locks.has(key));
  const third = withFileLock(key, () => order.push(3));
  hold.resolve();
  await Promise.all([second, third]);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(_locks.has(key), false);
});

test('失效锁接管：慢读者拿到旧内容后再恢复执行，不能移走新写者的锁', async (t) => {
  const { root, file, stale } = await setup(t);
  await fs.writeFile(file, JSON.stringify(stale));
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const read = fs.readFile;
  let caught = false;
  fs.readFile = async (...args) => {
    const raw = await read(...args);
    if (args[0] === file && !caught) {
      caught = true;
      started.resolve();
      await resume.promise;
    }
    return raw;
  };
  try {
    const slow = acquireWriterLock(root, { instanceId: 'slow' });
    await started.promise;
    const fast = await acquireWriterLock(root, { instanceId: 'fast' });
    resume.resolve();
    await assert.rejects(slow, { name: 'WriterLockError' });
    assert.equal(JSON.parse(await read(file, 'utf8')).instanceId, 'fast');
    assert.equal(await fast.release(), true);
  } finally {
    resume.resolve();
    fs.readFile = read;
  }
});

test('每轮四个独立进程竞争失效写锁，持有者唯一且与磁盘记录一致', { timeout: 60000 }, async (t) => {
  const { root, file, stale } = await setup(t);
  const children = Array.from({ length: 4 }, () => fork(new URL('../fixtures/lock-contender.mjs', import.meta.url),
    [], { execArgv: [], windowsHide: true }));
  const done = children.map((c) => once(c, 'exit'));
  const all = (op, round) => Promise.all(children.map(async (c, i) => {
    const reply = once(c, 'message', { signal: AbortSignal.timeout(10000) });
    c.send({ op, root, instanceId: round + '-' + i });
    return (await reply)[0];
  }));
  try {
    for (let round = 0; round < 12; round++) {
      await fs.writeFile(file, JSON.stringify({ ...stale, acquiredAt: round + 1 }), { flag: 'wx' });
      const results = await all('try', round);
      const winners = results.filter((r) => r.winner);
      assert.equal(winners.length, 1, JSON.stringify(results));
      assert.equal(results.filter((r) => r.error === 'WriterLockError').length, 3, JSON.stringify(results));
      assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).instanceId, winners[0].winner);
      assert.equal((await all('release', round)).filter((r) => r.released).length, 1);
      assert.deepEqual(await fs.readdir(root), []);
    }
  } finally {
    for (const child of children) if (child.connected) child.disconnect();
    await Promise.allSettled(done);
  }
});
