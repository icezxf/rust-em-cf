/**
 * AVSubtitles 字幕抓取（www.avsubtitles.com）—— 日系 AV 中文字幕补充源。
 *
 * 站点流程（2026-12 实测）：
 *   1) GET /search_results.php?search=<番号>  → 详情链接 /movieNNN/<slug>
 *   2) GET /movieNNN/<slug>                  → 字幕列表 /movieNNN/<slug>/subtitles/<lang>/<id>
 *      lang: zh(中文) / ja / en / es / fr / de / it ...（日系为主，也有欧美）
 *   3) GET /movieNNN/<slug>/subtitles/<lang>/<id> → download_page.php 表单(subid, revid)
 *   4) GET /download_page.php?subid=&revid=  → 实际字幕文件（可能是 zip/srt，或中转页）
 *
 * 注意：download_page.php 对部分出口 IP 超时/反爬。本模块只负责解析与下载，
 * 是否能拿到字节由调用方的网络环境决定（Actions 境外出口实测中）。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BASE = 'https://www.avsubtitles.com';

async function get(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Referer: BASE + '/' },
        redirect: 'follow',
        signal: AbortSignal.timeout(40000),
      });
      if (!r.ok) { lastErr = new Error(`HTTP ${r.status}`); continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      return { text: buf.toString('utf-8'), buf, type: r.headers.get('content-type') || '', url: r.url };
    } catch (e) { lastErr = e; await new Promise((res) => setTimeout(res, 1500)); }
  }
  throw lastErr || new Error('avsubtitles fetch failed');
}

const unescapeHtml = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** 搜索番号 → 第一个电影详情页相对路径 */
export async function searchAvSubtitles(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return null;
  const { text } = await get(`${BASE}/search_results.php?search=${encodeURIComponent(c)}`);
  // 形如 href="/movie23029/abp-001--rora-misaki-2013"
  const m = text.match(/href="(\/movie\d+\/[^"]+)"/i);
  if (!m) return null;
  return unescapeHtml(m[1]);
}

/** 详情页 → 字幕列表 [{lang, label, path}]，优先中文 */
export async function listAvSubtitles(detailPath) {
  const { text } = await get(`${BASE}${detailPath}`);
  const out = [];
  // <a ... href="/movieNNN/.../subtitles/zh/37578">Subtitle...
  const re = /href="(\/movie\d+\/[^"]*\/subtitles\/([a-z\-]+)\/(\d+))"/gi;
  let m;
  while ((m = re.exec(text))) {
    out.push({ path: unescapeHtml(m[1]), lang: m[2], id: m[3] });
  }
  // 去重
  const seen = new Set();
  return out.filter((x) => { const k = x.path; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** 字幕详情页 → download_page.php?subid=&revid= */
export async function getDownloadUrl(subtitlePath) {
  const { text } = await get(`${BASE}${subtitlePath}`);
  const subid = text.match(/name="subid"\s+value="(\d+)"/i)?.[1];
  const revid = text.match(/name="revid"\s+value="(\d+)"/i)?.[1];
  // 文件名（用于命名）
  const fname = text.match(/class="text-mono">([^<]+\.srt)/i)?.[1] || '';
  if (!subid || !revid) return null;
  return { url: `${BASE}/download_page.php?subid=${subid}&revid=${revid}`, fileName: fname, subid, revid };
}

/** 下载字幕字节 */
export async function downloadAvSubtitle(dlUrl) {
  const r = await get(dlUrl, 2);
  // 若返回的是 HTML 中转页，尝试从里面找真正的 .srt/.zip 链接
  if (/<html|<\!doctype/i.test(r.text.slice(0, 500))) {
    const m = r.text.match(/href="([^"]+\.(?:srt|zip))"/i)
      || r.text.match(/url=([^"']+\.(?:srt|zip))/i);
    if (m) return await get(new URL(unescapeHtml(m[1]), BASE).toString(), 2);
  }
  return r;
}

/** 一步到位：番号 → 中文字幕优先 → {ext,buf,name,via} */
export async function fetchAvSubtitles(code, langs = ['zh', 'en', 'ja']) {
  const detail = await searchAvSubtitles(code);
  if (!detail) return null;
  const list = await listAvSubtitles(detail);
  if (!list.length) return null;
  // 按偏好语言排序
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
      // 简单有效性：srt 应有时间轴 -->
      const asText = got.buf.toString('utf-8');
      const isSrt = /-->/.test(asText);
      const isZip = got.buf[0] === 0x50 && got.buf[1] === 0x4b; // PK
      if (!isSrt && !isZip) continue;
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
