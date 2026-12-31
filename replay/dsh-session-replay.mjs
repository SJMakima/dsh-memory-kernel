/**
 * 使用实际 DSH 插件入口、Cordis 与 SQLite。用最小服务桩投递工具和钩子，所有资料均在临时目录。
 * 先以 --stage 生成隔离副本，指定 DSH_PLUGIN_DIR 与 CORDIS_PATH，绝不读取已有记忆库。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { candidate } from '../fixtures/maintenance.js';

if (!process.env.DSH_PLUGIN_DIR || !process.env.CORDIS_PATH) throw new Error('需要 DSH_PLUGIN_DIR 和 CORDIS_PATH');
const pluginDir = path.resolve(process.env.DSH_PLUGIN_DIR);
const lib = path.join(pluginDir, 'lib/index.js');
assert.deepEqual(await fs.readFile(lib), await fs.readFile(new URL('../dsh/lib-index.js', import.meta.url)));
const { Context } = await import(pathToFileURL(process.env.CORDIS_PATH));
const { apply, inject } = await import(pathToFileURL(lib));
const { createKernel, defineDomain } = await import(pathToFileURL(path.join(pluginDir, 'src/index.js')));
const Database = createRequire(lib)('better-sqlite3');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-host-session-'));
const host = new Context();
const tools = new Map();
const handlers = new Map();
const services = {
  tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
  webServer: { register: () => () => {} },
  sessions: {}, sessionProjections: {}, sessionQuery: { listSessions: async () => [] }, llm: {},
};
for (const [key, service] of Object.entries(services)) host.provide(key, service);
const exec = (id) => ({ agent: { id: 'same-agent', session: { id } } });
const call = (key, args, id) => tools.get('memory_' + key).execute(args, exec(id));
let fiber;
let db;
try {
  const seed = await createKernel({ domains: [defineDomain({ id: 'dsh' })], gitInit: false, singleWriter: true,
    embeddingWorker: false, config: { storage: { root } } });
  let secret;
  try {
    await seed.init();
    secret = (await seed.remember(candidate('只在原会话使用紫色船票', {
      domainId: 'dsh', sensitivity: 'private',
    }))).entry;
  } finally { await seed.close(); }
  await fs.writeFile(path.join(root, 'session-blocklist.json'), '["dsh:blocked"]');
  fiber = host.plugin({
    name: 'dsh-memory-session-replay', inject,
    apply: (ctx) => apply(new Proxy(ctx, {
      get(target, key) {
        if (key === 'on') return (name, fn, opts) => {
          handlers.set(name, fn);
          return target.on(name, fn, opts);
        };
        return Reflect.get(target, key, target);
      },
    }), { root, enabled: true }),
  });
  await fiber;
  db = new Database(path.join(root, 'index.db'), { readonly: true, fileMustExist: true });
  const owner = 'dsh:a';
  const probe = { query: '紫色船票', sessionId: owner };
  const locator = { entry_id: secret.id, confirm: secret.id, sessionId: owner };
  assert.equal((await call('search', probe, owner)).count, 1);
  const context = await call('context', locator, owner);
  assert.equal(context.found, true);
  assert.equal('source_text' in context, false);   // 该可选字段在宿主 schema 中只能为 string
  for (const sid of ['dsh:b', 'dsh:blocked', undefined]) {
    assert.equal((await call('search', probe, sid)).count, 0);
    assert.equal((await call('context', locator, sid)).found, false);
    assert.equal((await call('forget', locator, sid)).forgotten, false);
  }

  const note = { text: '出门徒步时带折叠水杯', tags: ['出行'] };
  for (const sid of ['dsh:blocked', undefined]) {
    assert.match((await call('remember', note, sid)).status, /^skipped/);
    assert.equal((await call('inner', note, sid)).written, 0);
  }
  const r = await call('remember', note, 'dsh:b');
  assert.equal(r.status, 'written');
  assert.equal('entry_id' in await call('remember', { text: '🍵' }, owner), false);
  assert.equal(JSON.parse(db.prepare('SELECT provenance FROM entries WHERE id = ?').get(r.entry_id).provenance).session_id, 'dsh:b');

  const step = (sid, messages) => handlers.get('agent/pre-step')({ ...exec(sid), messages, turn: 1 },
    async () => ({ kind: 'continue', messages }));
  const user = { role: 'user', content: '帮我回忆一下紫色船票的具体安排' };
  const old = { role: 'user', source: { kind: 'memory-context' }, content: '历史注入不应写回原话' };
  const normal = await step(owner, [old, user]);
  const notice = normal.messages.filter((m) => m.source?.kind === 'memory-context');
  assert.equal(notice.length, 1);
  assert.ok(notice[0].content[0].text.includes(secret.text));
  assert.ok(notice[0].content[0].text.endsWith('</memory_context>'));
  assert.equal(normal.messages.filter((m) => m.content === user.content).length, 1);
  const literal = { role: 'user', content: '说明 <memory_context> 标签的作用' };
  assert.deepEqual((await step('dsh:blocked', [old, literal])).messages, [literal]);
  assert.deepEqual((await step(undefined, [old, literal])).messages, [literal]);
  const stream = handlers.get('agent/assistant-stream');
  for (const frame of [{ type: 'start' }, { type: 'chunk', chunk: { type: 'text-delta', text: '不应被记录' } },
    { type: 'end', outcome: { eventType: 'assistant/message' } }]) {
    stream({ frame: { ...frame, attemptId: 'dsh:blocked:1' } });
  }
  assert.equal(db.prepare("SELECT count(*) n FROM transcript WHERE session_id = 'dsh:blocked' OR text = ?").get(old.content).n, 0);
  assert.equal((await call('forget', locator, owner)).forgotten, true);
  assert.equal((await call('context', locator, owner)).found, false);
  console.log('✓ 生产入口会话回放通过，涵盖出身、工具读写与遗忘、通知剥离及禁用会话。');
} finally {
  db?.close();
  await fiber?.dispose?.();
  await fs.rm(root, { recursive: true, force: true });
}
