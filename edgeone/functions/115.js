/**
 * EdgeOne Pages 边缘函数：115 open API 中继。
 * 目的：Cloudflare 的 IP 被 115 拉黑（downurl 一律 590031），
 * 这里用 EdgeOne（腾讯边缘，非 Cloudflare）的出口去调 115。
 *
 * POST /115
 * body: { access_token, pick_code, action?: "downurl" | "userinfo" }
 */


export async function onRequest(context) {
  const { request } = context;
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'application/json; charset=utf-8',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'use POST' }), { status: 405, headers: cors });
  }
  const p = new URL(request.url).pathname;
  let body = {};
  try { body = await request.json(); } catch { /* ignore */ }
  const token = String(body.access_token || '');
  const pick = String(body.pick_code || '');
  const action = String(body.action || 'downurl');
  if (!token) return new Response(JSON.stringify({ error: 'missing access_token' }), { status: 400, headers: cors });

  // 关键：115 的签名直链**绑定签链时的 UA**（实测同 UA 200 / 换 UA 403），
  // 所以必须用客户端自己的 UA 签，否则客户端取流会 403。
  const ua = String(body.ua || '') || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  let res;
  let text = '';
  try {
    if (action === 'userinfo') {
      res = await fetch('https://proapi.115.com/open/user/info', { headers: { Authorization: `Bearer ${token}`, 'User-Agent': ua } });
    } else {
      if (!pick) return new Response(JSON.stringify({ error: 'missing pick_code' }), { status: 400, headers: cors });
      res = await fetch('https://proapi.115.com/open/ufile/downurl', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': ua,
        },
        body: new URLSearchParams({ pick_code: pick }).toString(),
      });
    }
    text = await res.text();
  } catch (e) {
    return new Response(JSON.stringify({ error: `fetch failed: ${String((e && e.message) || e).slice(0, 120)}` }), { status: 502, headers: cors });
  }
  return new Response(JSON.stringify({ status: res.status, body: text.slice(0, 4000), via: 'edgeone' }), { status: 200, headers: cors });
}
