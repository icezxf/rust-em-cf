/** JavDB 仅用于补评分/票数（QMS 同口径：搜索页 div.item → score） */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const SCORE_RE = /([\d.]+)\s*分.*?(\d+)\s*人/;
let lastReq = 0;
const cache = new Map();

const norm = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 返回 { rating(10 分制), votes } 或 null；失败静默 */
export async function javdbRating(code, { cookie = '', minIntervalMs = 15000, proxy = '' } = {}) {
  const want = norm(code);
  if (!want) return null;
  const hit = cache.get(want);
  if (hit && Date.now() - hit.at < 24 * 3600 * 1000) return hit.value;   // QMS javdb.go:53 缓存 24h

  // 番号变体：javdb 里 VR 片常登记成 DSVR-1572（不带前导 3），
  // 用 3DSVR-1572 查不到评分 → 逐个试，命中即止
  const variants = [code];
  const noLead = String(code).replace(/^\d+/, '');
  if (noLead && noLead !== code) variants.push(noLead);

  // ① 先走我们自己的 Worker 代理：Actions 的 IP 访问 javdb 一律 403，
  //    但 Worker 的出口在 Cloudflare 自家网络里，实测能正常拿到（rating/votes）。

  const proxyBase = proxy || process.env.JAVDB_PROXY || 'https://rust-em-cf.2435817633.workers.dev';
  if (proxyBase) {
    for (const tryCode of variants) {
      const purl = `${String(proxyBase).replace(/\/+$/, '')}/javdb/search?q=${encodeURIComponent(tryCode)}`;
      for (let i = 0; i < 2; i += 1) {
        try {
          const r = await fetch(purl, {
            headers: {
              'User-Agent': UA,
              // Worker 的 /javdb 已加 CI 鉴权（之前匿名可调），不带这个头会 401
              ...(process.env.CI_REFRESH_TOKEN ? { 'X-CI-Token': process.env.CI_REFRESH_TOKEN } : {}),
            },
            signal: AbortSignal.timeout(25000),
          });
          if (r.ok) {
            const j = await r.json();
            if (j && Number(j.rating) > 0) {
              // Worker 返回 javdb 原始的 5 分制，×2 转 10 分制（QMS javdb.go:140 同口径）
              const value = { rating: Number(j.rating) * 2, votes: Number(j.votes) || 0 };
              cache.set(want, { value, at: Date.now() });
              return value;
            }
            // upstream 200 但没解析到评分：javdb 限流时也回 200（页面里没有「X分, 由N人」）。
            // 这种情况重试一次代理（带 nocache 避开边缘缓存），不要直接掉到直连——
            // Actions 直连 javdb 必 403，反而把「瞬时限流」变成「彻底拿不到」。
            if (i === 0 && j && Number(j.upstream) === 200) {
              console.log(`     · JavDB 页面无评分（可能被限流），2 秒后重试代理`);
              await sleep(2000);
              continue;
            }
            break;   // 这条变体确实没评分，换下一个变体
          }
        } catch { /* 网络抖动，重试一次 */ }
        await sleep(1200);
      }
    }
  }
  const wait = Math.max(0, minIntervalMs - (Date.now() - lastReq));
  if (wait > 0) await sleep(wait);
  lastReq = Date.now();
  // QMS javdb.go:60-89 的做法：**单次请求**，靠 15 秒全局间隔避免限流，失败就返回。
  // 我们原来在这里做 4 次重试（2/4/8s 退避）——14 秒内打 4 次，正好把自己打成 403。
  let html = '';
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
    if (!r.ok) {
      console.log(`     ! JavDB HTTP ${r.status}（间隔 15s 仍被限流，多半是 IP 问题）`);
      return null;
    }
    html = await r.text();
    if (!html || !html.includes('class="item"')) {
      console.log('     ! JavDB 返回异常（Cloudflare 挑战或 Cookie 失效）');
      return null;
    }
  } catch (e) {
    console.log(`     ! JavDB 请求失败：${(e.message || '').slice(0, 40)}`);
    return null;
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
