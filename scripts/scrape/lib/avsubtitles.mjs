/**
 * AVSubtitles 字幕抓取（www.avsubtitles.com）—— 日系 AV 中文字幕补充源。
 *
 * 关键：必须维持 PHPSESSID session cookie！否则 download_page.php 超时/拿不到。
 * 站点流程（2026-12 实测，本机/家宽可通）：
 *   1) GET /search_results.php?search=<番号>  → 详情链接 /movieNNN/<slug>，同时下发 PHPSESSID
 *   2) GET /movieNNN/<slug>                  → 字幕列表 /movieNNN/<slug>/subtitles/<lang>/<id>
 *      lang: zh(中文) / ja / en / es / fr / de / it ...
 *   3) GET /movieNNN/<slug>/subtitles/<lang>/<id> → download_page.php?subid=&revid=
 *   4) GET /download_page.php?...            → 中转页，含 ./download_sub.php?subid=&revid=
 *   5) GET /download_sub.php?...             → 实际字幕 zip（PK），内含 *.srt
 *
 * 注意：GitHub Actions 出口对本站 403；家宽/本机带 session 可通。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BASE = 'https://www.avsubtitles.com';

// 简单 cookie jar（维持 PHPSESSID）
const jar = new Map();
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

function saveCookies(r) {
  for (const c of (r.headers.getSetCookie?.() || [])) {
    const [kv] = c.split(';');
    const idx = kv.indexOf('=');
    if (idx > 0) jar.set(kv.slice(0, idx).trim(), kv.slice(idx + 1).trim());
  }
}

async function get(url, { referer = BASE + '/', tries = 3 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          ...(jar.size ? { Cookie: cookieHeader() } : {}),
          ...(referer ? { Referer: referer } : {}),
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(45000),
      });
      saveCookies(r);
      if (!r.ok) { lastErr = new Error(`HTTP ${r.status}`); continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      return { text: buf.toString('utf-8'), buf, type: r.headers.get('content-type') || '', url: r.url, disposition: r.headers.get('content-disposition') || '' };
    } catch (e) { lastErr = e; await new Promise((res) => setTimeout(res, 1200)); }
  }
  throw lastErr || new Error('avsubtitles fetch failed');
}

const unescapeHtml = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** 搜索番号 → 第一个电影详情页相对路径（同时建立 session） */
export async function searchAvSubtitles(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return null;
  const { text } = await get(`${BASE}/search_results.php?search=${encodeURIComponent(c)}`);
  const m = text.match(/href="(\/movie\d+\/[^"]+)"/i);
  if (!m) return null;
  return unescapeHtml(m[1]);
}

/** 详情页 → 字幕列表 [{lang, label, path}] */
export async function listAvSubtitles(detailPath) {
  const { text } = await get(`${BASE}${detailPath}`, { referer: `${BASE}/search_results.php` });
  const out = [];
  const re = /href="(\/movie\d+\/[^"]*\/subtitles\/([a-z\-]+)\/(\d+))"/gi;
  let m;
  while ((m = re.exec(text))) out.push({ path: unescapeHtml(m[1]), lang: m[2], id: m[3] });
  const seen = new Set();
  return out.filter((x) => { if (seen.has(x.path)) return false; seen.add(x.path); return true; });
}

/** 字幕详情页 → download_page 中转页 → download_sub.php 真实直链 */
export async function getDownloadUrl(subtitlePath) {
  const { text } = await get(`${BASE}${subtitlePath}`, { referer: `${BASE}/` });
  const subid = text.match(/name="subid"\s+value="(\d+)"/i)?.[1];
  const revid = text.match(/name="revid"\s+value="(\d+)"/i)?.[1];
  const fname = text.match(/class="text-mono">([^<]+\.srt)/i)?.[1] || '';
  if (!subid || !revid) return null;
  // 走 download_page.php 中转页拿到 download_sub.php 直链（带 session）
  const page = await get(`${BASE}/download_page.php?subid=${subid}&revid=${revid}`, { referer: `${BASE}${subtitlePath}` });
  const dl = page.text.match(/href="([^"]*download_sub\.php\?[^"]+)"/i)?.[1];
  const url = dl ? new URL(dl, `${BASE}/download_page.php`).toString() : `${BASE}/download_sub.php?subid=${subid}&revid=${revid}`;
  return { url, fileName: fname, subid, revid };
}

/** 下载字幕字节（zip 或 srt） */
export async function downloadAvSubtitle(dlUrl) {
  return await get(dlUrl, { referer: `${BASE}/download_page.php`, tries: 2 });
}

/** 一步到位：番号 → 中文字幕优先 → {ext,buf,name,via} */
export async function fetchAvSubtitles(code, langs = ['zh', 'en', 'ja']) {
  const detail = await searchAvSubtitles(code);
  if (!detail) return null;
  const list = await listAvSubtitles(detail);
  if (!list.length) return null;
  const order = langs.map((l) => l.toLowerCase());
  list.sort((a, b) => {
    const ai = order.indexOf(a.lang.toLowerCase()); const bi = order.indexOf(b.lang.toLowerCase());
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
  });
  for (const sub of list) {
    try {
      const dl = await getDownloadUrl(sub.path);
      if (!dl) continue;
      const got = await downloadAvSubtitle(dl.url);
      if (!got || got.buf.length < 200) continue;
      const isZip = got.buf[0] === 0x50 && got.buf[1] === 0x4b; // PK
      const asText = got.buf.toString('utf-8');
      const isSrt = /-->/.test(asText);
      // zip 内容有效（PK 且 >500 字节）也接受
      if (!isSrt && !(isZip && got.buf.length > 500)) continue;
      return {
        ext: isZip ? 'zip' : 'srt',
        buf: got.buf,
        name: dl.fileName || `${String(code).trim()}.${isZip ? 'zip' : 'srt'}`,
        lang: sub.lang,
        candidates: list.length,
        via: 'avsubtitles',
      };
    } catch { /* 换下一个字幕 */ }
  }
  return null;
}
