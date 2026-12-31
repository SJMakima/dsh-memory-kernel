/**
 * §10 单进程内 per-path 异步互斥。
 * C6：不引入第二进程，所以进程内 Promise 链就够 —— 但**锁单元是具体文件路径**
 * （分片场景下是 `.../part-NN.md`，不是 `.../<date>.md`），否则同域同天的两个分片会互相覆盖。
 */
const locks = new Map();

export function withFileLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  // 只有仍排在队尾的任务可以回收自己的键，避免误删后续排队者的锁。
  const release = () => { if (locks.get(key) === tail) locks.delete(key); };
  const tail = next.then(release, release);
  locks.set(key, tail);
  return next;
}

export const _locks = locks;
