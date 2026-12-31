/** 逐文件清单必须与 ZIP 一一对应，最后一行单独绑定整个归档。 */
export function parseManifest(content) {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const whole = lines.pop()?.match(/^([0-9a-f]{64})  \(whole-archive\)$/);
  if (!whole) throw new Error('末行整包指纹缺失或格式错误');
  if (!lines.length) throw new Error('清单没有文件记录');
  const expected = new Map();
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match || match[2] === '(whole-archive)') throw new Error('文件记录格式错误或整包指纹重复');
    if (expected.has(match[2])) throw new Error('文件路径重复');
    expected.set(match[2], match[1]);
  }
  return { expected, wholeHash: whole[1] };
}
