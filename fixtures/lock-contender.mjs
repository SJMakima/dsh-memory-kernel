// 测试用独立进程。在所有参与者返回结果前，胜出者一直持锁。
import { acquireWriterLock } from '../src/storage/root-lock.js';

let held;
process.on('message', async ({ op, root, instanceId }) => {
  try {
    if (op === 'try') {
      held = await acquireWriterLock(root, { instanceId });
      process.send({ winner: instanceId });
    } else if (op === 'release') {
      const released = held ? await held.release() : false;
      held = null;
      process.send({ released });
    }
  } catch (err) {
    process.send({ error: err.name, code: err.code, message: err.message });
  }
});
process.on('disconnect', async () => { await held?.release(); });
