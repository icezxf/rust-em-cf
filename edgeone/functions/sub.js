/**
 * POST /sub {code} → 取 jav50 的字幕（Cloudflare / GitHub 出口都被 jav50 拦，用腾讯边缘出口）
 */
/** 字幕探测：POST /sub {code} → 取 jav50 的字幕文件（Cloudflare 出口被 jav50 403） */
export async function onRequest(context) {
  const { request } = context;
  const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8' };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  let body = {};
  try { body = await request.json(); } catch { /* ignore */ }
  const result = await handleSub(body);
  return new Response(JSON.stringify(result), { headers: cors });
}

async function handleSub(body) {
  const code = String(body.code || '').trim().toUpperCase();
  if (!code) return { error: 'missing code' };
  const lang = String(body.lang || 'zh-Hans');
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  // ① 先抓作品页：jav50 现在只给带 exp/sig 的临时链接，裸 /subtitles/xx.srt 一律 404
  const page = `https://jav50.com/zh-Hans/work/${encodeURIComponent(code)}`;
  let html = '';
  try {
    const r = await fetch(page, { headers: { 'User-Agent': ua, Referer: 'https://jav50.com/' } });
    if (!r.ok) return { ok: false, stage: 'page', status: r.status };
    html = await r.text();
  } catch (e) {
    return { ok: false, stage: 'page', error: String((e && e.message) || e).slice(0, 80) };
  }
  // 页面里的 JSON 是转义过的（\"lang\":\"zh-Hans\"）
  const norm = html.replace(/\\"/g, '"').replace(/&amp;/g, '&').replace(/\\u0026/g, '&');
  const items = [...norm.matchAll(/\{"lang":"([a-zA-Z-]+)"[^{}]*?"srtUrl":"([^"]+)"/g)]
    .map((m) => ({ lang: m[1], url: m[2] }));
  if (!items.length) return { ok: false, stage: 'parse', len: html.length };
  const pick = items.find((x) => x.lang === lang) || items.find((x) => x.lang === 'zh-Hant')
    || items.find((x) => x.lang === 'zh') || items.find((x) => x.lang === 'en') || items[0];
  const url = pick.url.startsWith('http') ? pick.url : `https://jav50.com${pick.url}`;
  // ② 用签名链接下载（exp 有时效，立刻取）
  try {
    const r = await fetch(url, { headers: { 'User-Agent': ua, Referer: page } });
    const t = await r.text();
    return { ok: r.ok && /-->/.test(t), status: r.status, lang: pick.lang, url, len: t.length, text: t.slice(0, 4000000) };
  } catch (e) {
    return { ok: false, stage: 'download', error: String((e && e.message) || e).slice(0, 80) };
  }
}
