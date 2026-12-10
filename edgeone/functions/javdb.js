/**
 * POST /javdb {q} → javdb 搜索页 HTML 片段
 * Cloudflare 出口访问 javdb 时好时坏（限流页也是 200，只是没有评分），
 * 需要备用出口时走这里。
 */
export async function onRequest(context) {
  const { request } = context;
  const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8' };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  let body = {};
  try { body = await request.json(); } catch { /* ignore */ }
  const q = String(body.q || '').trim();
  if (!q) return new Response(JSON.stringify({ error: 'missing q' }), { status: 400, headers: cors });
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const url = `https://javdb.com/search?f=all&q=${encodeURIComponent(q)}`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': ua, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: 'https://javdb.com/' } });
    const html = await r.text();
    const m = html.match(/([\d.]+)\s*分[,，]\s*由\s*(\d+)\s*人/);
    return new Response(JSON.stringify({
      status: r.status, len: html.length, rating: m ? Number(m[1]) : 0, votes: m ? Number(m[2]) : 0,
      hasScore: !!m, via: 'edgeone',
    }), { headers: cors });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e && e.message) || e).slice(0, 80) }), { status: 502, headers: cors });
  }
}
