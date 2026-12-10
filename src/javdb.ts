/**
 * JavDB 代理（给 GitHub Actions 用）。
 *
 * 背景：Actions 的 IP 访问 javdb.com 一律 403（Cloudflare 挑战，连首页都拦），
 * 但 Worker 的出口在 Cloudflare 自家网络里，实测能正常拿到页面：
 *   SSNI-658 → rating 4.5 / 2407 人
 *   IPX-398  → rating 4.59 / 4149 人
 *
 * 路由：
 *   GET /javdb/search?q=<番号>  → { code, rating, votes, upstream }
 *
 * 只代理「按番号搜索」这一个固定路径，不接受任意 URL（避免变成开放代理）。
 */

export type FetchVia = (url: string, headers?: Record<string, string>) => Promise<{ status: number; text: string }>;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
  });
}

/** 从 javdb 搜索页 HTML 里取评分与票数（形如 `4.5分, 由2407人`） */
export function parseJavdbScore(html: string): { rating: number; votes: number } {
  const m = String(html || '').match(/([\d.]+)\s*分[,，]\s*由\s*(\d+)\s*人/);
  if (!m) return { rating: 0, votes: 0 };
  return { rating: Number(m[1]) || 0, votes: Number(m[2]) || 0 };
}

export async function handleJavdb(
  request: Request,
  segments: string[],
  via?: FetchVia,
  relay = '',
): Promise<Response> {
  if (segments[1] !== 'search') return json({ error: 'not found' }, 404);
  const q = (new URL(request.url).searchParams.get('q') || '').trim();
  if (!q) return json({ error: 'missing q' }, 400);

  // 命中 Cloudflare 边缘缓存就直接返回（同一番号一天内只回源一次）
  // nocache=1 用于验证「代理到底通不通」（排除缓存命中的假象）
  const nocache = new URL(request.url).searchParams.get('nocache') === '1';
  const cache = (globalThis as { caches?: { default: Cache } }).caches?.default;
  const cacheKey = new Request(`https://javdb.cache/search?q=${encodeURIComponent(q)}`, { method: 'GET' });
  if (cache && !nocache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const target = `https://javdb.com/search?f=all&q=${encodeURIComponent(q)}`;
  let upstream = 0;
  try {
    // 优先走固定在亚太的 Durable Object（出口不在美国，绕开 javdb 的地区封锁）
    const out = via
      ? await via(target, { Referer: 'https://javdb.com/' })
      : await (await fetch(target, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: 'https://javdb.com/' },
      })).text().then((t) => ({ status: 200, text: t }));
    upstream = out.status;
    if (out.status === 200) {
      const html = out.text;
      const { rating, votes } = parseJavdbScore(html);
      const res = json({ code: q, rating, votes, upstream });
      if (cache && rating > 0 && !nocache) {
        try { await cache.put(cacheKey, res.clone()); } catch { /* 缓存失败不影响结果 */ }
      }
      return res;
    }
  } catch {
    upstream = 0;
  }
  // ② 中继兜底：Cloudflare 偶尔拿到限流页（200 但没有评分），换 EdgeOne 出口再试一次
  if (relay) {
    try {
      const base = String(relay).replace(/\/+$/, '');
      const r = await fetch(`${base}/javdb`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q }),
      });
      const j = (await r.json()) as { rating?: number; votes?: number; hasScore?: boolean; status?: number };
      if (j?.hasScore && Number(j.rating) > 0) {
        const res = json({ code: q, rating: Number(j.rating), votes: Number(j.votes) || 0, upstream: Number(j.status) || 200, via: 'edgeone' });
        if (cache && !nocache) { try { await cache.put(cacheKey, res.clone()); } catch { /* ignore */ } }
        return res;
      }
    } catch { /* 中继也失败就按没拿到处理 */ }
  }
  // 上游失败也返回 200 + rating 0，让调用方按「没拿到」处理，而不是抛错
  return json({ code: q, rating: 0, votes: 0, upstream });
}
