// javzimu 在 Azure 出口是否可用（本机连接被断）
const cases = [
  ['javzimu 首页', 'https://javzimu.com/'],
  ['javzimu search', 'https://javzimu.com/search/ssni658'],
  ['javzimu api/search', 'https://javzimu.com/api/search?name=ssni-658'],
  ['subhd 搜索', 'https://subhd.tv/search/SSNI'],
];
for (const [name, url] of cases) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', Referer: 'https://javzimu.com/' }, signal: AbortSignal.timeout(25000) });
    const t = await r.text();
    console.log(`${name.padEnd(20)} HTTP ${String(r.status).padEnd(4)} ${String(t.length).padStart(7)}B`, t.slice(0, 90).replace(/\s+/g, ' '));
  } catch (e) { console.log(`${name.padEnd(20)} 失败 ${(e.cause?.code || e.message || '').slice(0, 40)}`); }
}
