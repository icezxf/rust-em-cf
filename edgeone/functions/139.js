/**
 * EdgeOne Pages 边缘函数：139（移动云盘）API 透传代理。
 * 目的：GitHub Actions（Azure）到 personal-kd-njs.yun.139.com 经常 ETIMEDOUT，
 * Cloudflare Worker 能通但单次 3~6s；EdgeOne 国内节点理论上更快。
 *
 * 这里只做纯 HTTP 转发：调用方（sync-139）已经算好 mcloud-sign 签名与全部 header，
 * 本函数不碰凭据、不懂签名，只把请求原样发给 139 并把响应带回来。
 *
 * POST /139
 * body: { url, method?, headers?, body? }
 * 只允许 139 官方域名（防止被当成开放代理）。
 */
const ALLOW = /^https:\/\/[a-z0-9.-]*\.?yun\.139\.com\//i;

export async function onRequest(context) {
  const { request } = context;
  const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8' };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'use POST' }), { status: 405, headers: cors });
  let p = {};
  try { p = await request.json(); } catch { /* ignore */ }
  const url = String(p.url || '');
  if (!ALLOW.test(url)) return new Response(JSON.stringify({ error: 'host not allowed' }), { status: 400, headers: cors });
  const method = String(p.method || 'POST').toUpperCase();
  const headers = (p.headers && typeof p.headers === 'object') ? p.headers : {};
  try {
    const r = await fetch(url, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : (p.body == null ? undefined : String(p.body)),
    });
    const text = await r.text();
    // 不截断：139 一个 500 条的目录 JSON 远超 20KB，截断会让同步漏文件、
    // 进而把漏掉的 strm 当孤儿误删。直接把原始响应体透传。
    return new Response(text, { status: r.status, headers: cors });
  } catch (e) {
    return new Response(JSON.stringify({ error: `fetch failed: ${String((e && e.message) || e).slice(0, 120)}` }), { status: 502, headers: cors });
  }
}
