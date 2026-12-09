#!/usr/bin/env node
/**
 * JavDB 可达性探测：在 Actions（或本地）跑，打印各种请求组合的状态码。
 * 目的：确认 403 到底是「IP 级封锁」还是「缺某个头 / 需要 cookie」。
 *
 * 用法：node scripts/scrape/javdb-probe.mjs [code]
 */
const CODE = process.argv[2] || 'SSNI-658';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BASE_HEADERS = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
};

const CASES = [
  { name: '裸 UA', url: `https://javdb.com/search?f=all&q=${CODE}`, headers: { 'User-Agent': UA } },
  { name: 'UA + Referer', url: `https://javdb.com/search?f=all&q=${CODE}`, headers: { 'User-Agent': UA, Referer: 'https://javdb.com/' } },
  { name: 'UA + 全套浏览器头', url: `https://javdb.com/search?f=all&q=${CODE}`, headers: { 'User-Agent': UA, Referer: 'https://javdb.com/', ...BASE_HEADERS } },
  { name: 'UA + over18 cookie', url: `https://javdb.com/search?f=all&q=${CODE}`, headers: { 'User-Agent': UA, Referer: 'https://javdb.com/', Cookie: 'over18=1; locale=zh', ...BASE_HEADERS } },
  { name: '首页（看是否整体封）', url: 'https://javdb.com/', headers: { 'User-Agent': UA, ...BASE_HEADERS } },
  { name: '详情页路径', url: `https://javdb.com/search?q=${CODE}`, headers: { 'User-Agent': UA, Referer: 'https://javdb.com/', ...BASE_HEADERS } },
];

function analyse(html) {
  const out = [];
  if (/just a moment|challenge-platform|cf-challenge/i.test(html)) out.push('CF挑战页');
  if (html.includes('class="item"')) out.push('有结果列表');
  if (html.includes('class="score"')) out.push('有评分块');
  const m = html.match(/([\d.]+)\s*分,\s*由\s*(\d+)\s*人/);
  if (m) out.push(`评分=${m[1]}(${m[2]}人)`);
  return out.join(' / ') || '(无明显特征)';
}

console.log(`探测番号：${CODE}`);
for (const c of CASES) {
  let line = `${c.name.padEnd(18)} → `;
  try {
    const r = await fetch(c.url, { headers: c.headers, signal: AbortSignal.timeout(25000), redirect: 'follow' });
    const html = await r.text();
    line += `HTTP ${r.status} ${html.length}B | ${analyse(html)}`;
    if (r.status !== 200 && html.length < 4000) line += ` | ${html.replace(/\s+/g, ' ').slice(0, 80)}`;
  } catch (e) {
    line += `失败 ${(e.cause && (e.cause.code || e.cause.message) || e.message || '').slice(0, 40)}`;
  }
  console.log(line);
  await new Promise((x) => setTimeout(x, 1500));
}
