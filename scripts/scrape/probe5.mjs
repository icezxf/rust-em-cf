// 从 Actions 试各种「非 Cloudflare 出口」的转发服务取 javdb 评分
const code = 'SSNI-658';
const target = `https://javdb.com/search?f=all&q=${code}`;
const list = [
  ['直连', target],
  ['allorigins raw', `https://api.allorigins.win/raw?url=${encodeURIComponent(target)}`],
  ['allorigins get', `https://api.allorigins.win/get?url=${encodeURIComponent(target)}`],
  ['corsproxy.io', `https://corsproxy.io/?${encodeURIComponent(target)}`],
  ['corsproxy.org', `https://corsproxy.org/?${encodeURIComponent(target)}`],
  ['thingproxy', `https://thingproxy.freeboard.io/fetch/${target}`],
  ['jina reader', `https://r.jina.ai/${target}`],
];
for (const [name, url] of list) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000), redirect: 'follow' });
    const t = await r.text();
    const m = t.match(/([\d.]+)\s*分[,，]\s*由\s*(\d+)\s*人/) || t.match(/([\d.]+)\s*分/);
    console.log(`${name.padEnd(18)} HTTP ${r.status} ${t.length}B | 评分=${m ? m[1] : '(无)'} | ${t.slice(0, 70).replace(/\s+/g, ' ')}`);
  } catch (e) {
    console.log(`${name.padEnd(18)} 失败 ${(e.cause && (e.cause.code || e.message) || e.message || '').slice(0, 40)}`);
  }
  await new Promise((x) => setTimeout(x, 1000));
}
