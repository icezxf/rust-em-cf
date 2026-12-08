/** JavDB 仅用于补评分/票数（QMS 同口径：搜索页 div.item → score） */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const SCORE_RE = /([\d.]+)\s*分.*?(\d+)\s*人/;
let lastReq = 0;
const cache = new Map();

const norm = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 返回 { rating(10 分制), votes } 或 null；失败静默 */
export async function javdbRating(code, { cookie = '', minIntervalMs = 15000 } = {}) {
  const want = norm(code);
  if (!want) return null;
  const hit = cache.get(want);
  if (hit && Date.now() - hit.at < 12 * 3600 * 1000) return hit.value;
  const wait = Math.max(0, minIntervalMs - (Date.now() - lastReq));
  if (wait > 0) await sleep(wait);
  lastReq = Date.now();
  try {
    const r = await fetch(`https://javdb.com/search?f=all&q=${encodeURIComponent(code)}`, {
      headers: {
        'User-Agent': UA, Referer: 'https://javdb.com/',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) return null;
    const html = await r.text();
    const blocks = html.split('class="item"').slice(1);
    for (const b of blocks) {
      const mCode = b.match(/<strong[^>]*>([^<]+)<\/strong>/);
      if (!mCode || norm(mCode[1]) !== want) continue;
      const mScore = b.match(/class="value"[^>]*>([\s\S]*?)<\/span>/);
      if (!mScore) return null;
      const text = mScore[1].replace(/\s+/g, ' ').trim();
      const m = text.match(SCORE_RE);
      if (!m) return null;
      const value = { rating: Math.min(10, Number(m[1]) * 2), votes: Number(m[2]) };
      cache.set(want, { value, at: Date.now() });
      return value;
    }
  } catch { /* 静默 */ }
  return null;
}
