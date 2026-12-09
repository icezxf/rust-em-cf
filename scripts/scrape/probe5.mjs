// 从 Actions 验证 Worker 代理（nocache=1，排除缓存假象）+ 多个新番号
const P = process.env.SCRAPE_PROXY || 'https://rust-em-cf.2435817633.workers.dev';
const codes = ['PRED-500', 'MIDE-900', 'SSIS-900', 'SONE-299'];
for (const code of codes) {
  for (const url of [
    `${P}/javdb/search?q=${code}&nocache=1`,
    `${P}/sub/jav50work?code=${code}`,
  ]) {
    const label = `${code} ${url.includes('javdb') ? 'javdb' : 'jav50'}`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(35000) });
      const b = await r.text();
      console.log(`${label.padEnd(20)} HTTP ${r.status} | ${b.slice(0, 110).replace(/\s+/g, ' ')}`);
    } catch (e) {
      console.log(`${label.padEnd(20)} 失败 ${(e.cause && (e.cause.code || e.message) || e.message || '').slice(0, 40)}`);
    }
    await new Promise((x) => setTimeout(x, 600));
  }
}
