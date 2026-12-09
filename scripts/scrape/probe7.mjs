// 最终验收：从 Actions 里打我们自己的 Worker 接口
const P = process.env.SCRAPE_PROXY || 'https://rust-em-cf.2435817633.workers.dev';
const cases = [
  ['javdb SSNI-658', `${P}/javdb/search?q=SSNI-658&nocache=1`],
  ['javdb DSVR-1572', `${P}/javdb/search?q=DSVR-1572&nocache=1`],
  ['javdb SONE-299', `${P}/javdb/search?q=SONE-299&nocache=1`],
  ['jav50 字幕 SSNI-658', `${P}/sub/jav50?code=SSNI-658`],
  ['jav50 字幕 SONE-299', `${P}/sub/jav50?code=SONE-299`],
  ['jav50 标题 SONE-299', `${P}/sub/jav50work?code=SONE-299`],
  ['subtitlecat SSNI-658', `${P}/sub/subtitlecat?code=SSNI-658`],
];
for (const [name, url] of cases) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(50000) });
    const b = await r.text();
    const isSrt = /-->/.test(b);
    console.log(`${name.padEnd(22)} HTTP ${String(r.status).padEnd(4)} ${String(b.length).padStart(6)}B${isSrt ? ' ★SRT' : ''} | ${b.slice(0, 70).replace(/\s+/g, ' ')}`);
  } catch (e) {
    console.log(`${name.padEnd(22)} 失败 ${(e.cause && (e.cause.code || e.message) || e.message || '').slice(0, 40)}`);
  }
  await new Promise((x) => setTimeout(x, 700));
}
