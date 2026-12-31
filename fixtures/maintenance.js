import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createKernel } from '../src/kernel.js';
import { defineDomain } from '../src/adapters/local-archive.js';
import { createHashEmbedder } from '../src/adapters/hash-embedder.js';

// 单个用例可复用同一份 Markdown，或在写者旁挂只读实例。测试永不使用宿主目录。
export async function sandbox(t, options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-check-'));
  const root = path.join(base, options.subdir ?? 'root');
  const instances = [];
  t.after(async () => {
    for (const k of instances.reverse()) await k.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  async function open(extra = {}) {
    const { config, ...opts } = { ...options, ...extra };
    const k = await createKernel({
      gitInit: false,
      domains: [defineDomain({ id: 'demo' })],
      embedder: createHashEmbedder(32),
      ...opts,
      config: { embedding: { dim: 32 }, write: { p0aBypassRouting: true }, ...config,
        storage: { root, dbPath: path.join(root, 'index.db'), ...config?.storage } },
    });
    instances.push(k);
    await k.init();
    return k;
  }
  return { root, open, k: await open() };
}

export function candidate(text, extra = {}) {
  const domainId = extra.domainId ?? 'demo';
  return {
    domainId, text, entryType: 'fact', topicTags: ['偏好'],
    triples: [{ subject: '用户', attribute: text, value: '偏好' }],
    sourceRef: { adapter_id: domainId, locator: 'manual' },
    provenance: { session_id: domainId + ':a', message_ids: [], extract_task_id: 'manual',
      model_version: 'manual', extracted_at: Date.now(), source_content_hash: '' },
    ...extra,
  };
}
