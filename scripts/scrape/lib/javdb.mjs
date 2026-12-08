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
  // 实测 javdb.com 会间歇性 403（IP 限流）/空响应/连接重置，所以带退避重试。
  // 无 Cookie 也能拿到，但不如带 Cookie 稳定。
  let html = '';
  const backoff = [2000, 4000, 8000];
  for (let attempt = 0; attempt < backoff.length + 1; attempt += 1) {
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
      if (r.ok) {
        html = await r.text();
        if (html && html.includes('class="item"')) break;
      }
    } catch { /* 网络抖动，退避重试 */ }
    if (attempt < backoff.length) await sleep(backoff[attempt]);
  }
  if (!html) return null;
  {
    const blocks = html.split('class="item"').slice(1);
    for (const b of blocks) {
      const mCode = b.match(/<strong[^>]*>([^<]+)<\/strong>/);
      if (!mCode || norm(mCode[1]) !== want) continue;
      // 只从 class="score" 那一段取：整块剥标签会把标题里的「270分」（片长）也匹配进来，
      // 导致评分被算成 270×2 → 上限 10。评分块内部还有嵌套 <span>，所以不能靠 </span> 截断。
      const si = b.indexOf('class="score"');
      const seg = si >= 0 ? b.slice(si, si + 600) : '';
      const plain = seg.replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ');
      const m = plain.match(SCORE_RE);
      if (!m) continue;
      const value = { rating: Math.min(10, Number(m[1]) * 2), votes: Number(m[2]) };
      cache.set(want, { value, at: Date.now() });
      return value;
    }
  }
  return null;
}
