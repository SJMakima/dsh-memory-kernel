import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTools } from '../src/index.js';
import { defineDomain } from '../src/adapters/local-archive.js';
import { localDate } from '../src/core/diary.js';
import { candidate, sandbox } from '../fixtures/maintenance.js';

const domains = () => [defineDomain({ id: 'demo' }), defineDomain({ id: 'more' })];

test('CLI --shared 在无人持锁时也拒绝写入，不重建维度、不自动初始化错误路径', async (t) => {
  const { root, k, open } = await sandbox(t, { singleWriter: true });
  await k.remember(candidate('共享模式检索这条记录'));
  await k.close();
  const file = path.join(root, 'index.db');
  const before = await fs.readFile(file);
  const cli = fileURLToPath(new URL('../bin/dsh-memory.js', import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args, '--shared', '--domain', 'demo']);
  const result = await run('search', '共享模式', '--root', root);
  assert.match(result.stdout, /共享模式检索这条记录/);
  await assert.rejects(run('remember', '这里不允许写入', '--root', root), /只读旁路/);
  const missing = path.join(root, 'missing');
  await assert.rejects(run('stats', '--root', missing));
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(file), before);
  const reader = await open({ readOnly: true });
  assert.equal(reader.db.readonly, true);
  assert.equal(reader.writerLock, null);
  assert.equal(reader.db.prepare('SELECT dim FROM model_meta').get().dim, 32);
  assert.equal(reader.db.prepare('SELECT count(*) n FROM retrieval_log').get().n, 0);
});

test('工具遗忘：知道 ID 和确认串仍需可信会话，普通宿主兜底域不能代替会话身份', async (t) => {
  const { k } = await sandbox(t, { domains: [defineDomain({ id: 'demo', matchSessionId: () => true })] });
  const { entry } = await k.remember(candidate('只对原对话可见的个人安排', { sensitivity: 'private' }));
  await k.remember(candidate('公开对话的个人安排'));
  const tools = createTools(k);
  const args = { entry_id: entry.id, confirm: entry.id, sessionId: 'demo:a' };
  assert.equal((await tools.memory_search.handler({ query: '个人安排', sessionId: 'demo:a' })).results.length, 0);
  for (const ctx of [{}, { sessionId: 'demo:b' }]) {
    assert.equal((await tools.memory_forget.handler(args, ctx)).forgotten, false);
  }
  assert.equal((await k.tombstonedIds()).size, 0);
  const owner = { sessionId: 'demo:a' };
  await assert.rejects(tools.memory_forget.handler({ ...args, confirm: 'other' }, owner), /确认/);
  assert.equal((await tools.memory_forget.handler(args, owner)).forgotten, true);
  assert.equal((await k.tombstonedIds()).size, 1);
});
const messages = (content) => [
  { role: 'user', content: '<memory_context>旧轮内容</memory_context>\n原文' },
  { role: 'user', content },
];

test('I9：完整检索和寒暄两条路径都只组装当前会话可见的有效记忆', async (t) => {
  const { k } = await sandbox(t);
  await k.remember(candidate('只在原会话使用暗蓝色标注', { entryType: 'boundary', sensitivity: 'private' }));
  const old = await k.remember(candidate('已经废除的标注技巧', { entryType: 'skill' }));
  k.db.prepare("UPDATE entries SET superseded_by = 'replaced' WHERE id = ?").run(old.entry.id);
  for (const query of ['好的', '我有什么标注习惯']) {
    const a = await k.preStep({ sessionId: 'demo:a', messages: messages(query) });
    const b = await k.preStep({ sessionId: 'demo:b', messages: messages(query) });
    assert.match(a.system, /暗蓝色/);
    assert.doesNotMatch(a.system, /已经废除/);
    assert.doesNotMatch(b.system, /暗蓝色|已经废除/);
    assert.doesNotMatch(JSON.stringify(b.messages), /暗蓝色|已经废除|旧轮内容/);
  }
  k.applyConfigPatch({ plugin: { blockedSessions: ['demo:a'] } });
  const off = await k.preStep({ sessionId: 'demo:a', messages: messages('我有什么标注习惯') });
  assert.equal(off.system, '');
  assert.doesNotMatch(JSON.stringify(off.messages), /暗蓝色|旧轮内容/);
});

test('I9：宿主未给身份时域名不能充当私密会话，可信 viewer 在 search 和 context 一致', async (t) => {
  const { k } = await sandbox(t);
  const c = candidate('私有的青绿色资料夹', { sensitivity: 'private' });
  c.provenance.session_id = 'demo';
  const { entry } = await k.remember(c);
  const tools = createTools(k);
  const query = { query: '资料夹', domain: 'demo' };
  assert.deepEqual((await tools.memory_search.handler(query, {})).results, []);
  k.applyConfigPatch({ privacy: { ownerIds: ['owner'] } });
  const ctx = { sessionId: 'demo', viewer: 'owner' };
  assert.equal((await tools.memory_search.handler(query, ctx)).results[0].id, entry.id);
  assert.equal((await tools.memory_context.handler({ entry_id: entry.id }, ctx)).found, true);
  assert.deepEqual((await tools.memory_search.handler({ ...query, viewer: 'owner' }, { sessionId: 'demo' })).results, []);
});

test('全域融合仅记录最终返回集合，验证反馈绑定本次检索，关闭后不可从 context 取跨域条目', async (t) => {
  const { k } = await sandbox(t, { domains: domains() });
  await k.remember(candidate('本地的绿色标注本'));
  const b = await k.remember(candidate('外域的绿色标注本', { domainId: 'more' }));
  const req = { sessionId: 'demo:a', query: '绿色标注本', topK: 1, requestId: 'fusion' };
  const result = await k.search(req);
  const ids = result.entries.map((e) => e.id);
  assert.equal(ids.length, 1);
  const log = k.db.prepare('SELECT * FROM retrieval_log WHERE request_id = ?').get(req.requestId);
  assert.equal(log.domain_id, 'demo');
  assert.deepEqual(JSON.parse(log.entry_ids), ids);
  const events = k.db.prepare("SELECT entry_id FROM activation_events WHERE kind = 'retrieval'").all();
  assert.deepEqual(events.map((e) => e.entry_id), ids);
  assert.deepEqual(result.trace.candidates.filter((e) => e.finalRank).map((e) => e.entryId), ids);
  assert.ok(await k.context(b.entry.id, req));
  k.applyConfigPatch({ retrieve: { allDomains: { enabled: false } } });
  assert.equal(await k.context(b.entry.id, req), null);
  const r = await k.search({ ...req, topK: 5, allDomains: true, domainId: 'more' });
  assert.ok(r.entries.every((e) => e.domain_id === 'demo'));
});

test('域级日记不把 private 条目复制为无权限标记的正文', async (t) => {
  const { k } = await sandbox(t);
  const now = Date.now();
  await k.remember(candidate('普通信息可以进入日记', { observedAt: now }));
  await k.remember(candidate('私密信息不进入公共日记', { sensitivity: 'private', observedAt: now }));
  const date = localDate(now);
  await k.diary.ensure({ domainId: 'demo', date, now });
  const diary = k.diary.get('demo', date);
  assert.match(diary.content, /普通信息/);
  assert.doesNotMatch(diary.content, /私密信息/);
});

test('CLI context 以本地会话取回 CLI remember 的条目', async (t) => {
  const { root } = await sandbox(t);
  const cli = fileURLToPath(new URL('../bin/dsh-memory.js', import.meta.url));
  const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,
    [cli, ...args, '--root', root + '/cli'])).stdout);
  const entry = await run('remember', '用命令行记住咖啡品种', '--triple', '用户|饮品|咖啡');
  assert.equal(entry.status, 'written');
  const result = await run('context', entry.entry_id);
  assert.equal(result.found, true);
  assert.equal(result.entry.id, entry.entry_id);
});
