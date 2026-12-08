/** OpenSubtitles hash（oshash）：前 64KB + 后 64KB + 文件大小，按 64 位小端累加 */
const UA = 'Mozilla/5.0';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchRange(url, start, end, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, Range: `bytes=${start}-${end}` },
        signal: AbortSignal.timeout(30000), redirect: 'follow',
      });
      if (r.status === 206) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length && buf.length <= end - start + 1 + 1024) return buf;
      } else if (r.status === 200) {
        // 服务器忽略 Range：只在响应很小时接受，避免把整部片读进内存
        const len = Number(r.headers.get('content-length') || 0);
        if (len && len <= 256 * 1024) return Buffer.from(await r.arrayBuffer());
      }
    } catch { /* 重试 */ }
    await sleep(1000 * (i + 1));
  }
  return null;
}

async function headSize(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000), redirect: 'follow' });
    const n = Number(r.headers.get('content-length') || 0);
    if (n > 0) return n;
  } catch { /* 忽略 */ }
  return 0;
}

export function oshashFromBuffers(first, last, size) {
  if (!size || !first || !first.length) return '';
  const big = 1n << 64n;
  let sum = BigInt(size);
  const merge = (buf, offset) => {
    const n = Math.min(buf.length, 65536);
    for (let i = 0; i + 8 <= n; i += 8) {
      let v = 0n;
      for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(buf[offset + i + k]);
      sum = (sum + v) % big;
    }
  };
  merge(first, 0);
  if (last && last.length) merge(last, 0);
  return sum.toString(16).padStart(16, '0');
}

/** 从直链计算 oshash；失败返回空字符串 */
export async function computeOshash(url, sizeHint = 0) {
  if (!url) return '';
  const size = Number(sizeHint) > 0 ? Number(sizeHint) : await headSize(url);
  if (!size || size < 128 * 1024) return '';
  const first = await fetchRange(url, 0, 65535);
  const last = await fetchRange(url, size - 65536, size - 1);
  if (!first || !last) return '';
  return oshashFromBuffers(first, last, size);
}
