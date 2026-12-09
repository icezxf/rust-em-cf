// 从 Actions 验证：Worker 的 javdb(DO) + 三种字幕源
const P = process.env.SCRAPE_PROXY || 'https://rust-em-cf.2435817633.workers.dev';
const code = 'SSNI-658';
const cases = [
  ['javdb(DO)', `${P}/javdb/search?q=${code}&nocache=1`],
  ['javdb(DO) VR', `${P}/javdb/search?q=DSVR-1572&nocache=1`],
  ['jav50 字幕', `${P}/sub/jav50?code=${code}`],
  ['subtitlecat', `${P}/sub/subtitlecat?code=${code}`],
  ['javzimu', `${P}/sub/javzimu?code=${code}`],
  ['直连 subtitlecat', `https://subtitlecat.com/index.php?search=${code}`],
];
for (const [name, url] of cases) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(45000) });
    const b = await r.text();
    const isSrt = /-->/.test(b);
    console.log(`${name.padEnd(18)} HTTP ${String(r.status).padEnd(4)} ${String(b.length).padStart(6)}B${isSrt ? ' ★SRT' : ''} | ${b.slice(0, 80).replace(/\s+/g, ' ')}`);
  } catch (e) {
    console.log(`${name.padEnd(18)} 失败 ${(e.cause && (e.cause.code || e.message) || e.message || '').slice(0, 40)}`);
  }
  await new Promise((x) => setTimeout(x, 800));
}
