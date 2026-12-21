/**
 * OpenSubtitles V3（Stremio addon）字幕下载 —— 完全免 key/免注册。
 *
 * 站点（2026-12 实测）：
 *   电影：GET https://opensubtitles-v3.strem.io/subtitles/movie/{imdbId}.json
 *   剧集：GET https://opensubtitles-v3.strem.io/subtitles/series/{imdbId}:{season}:{episode}.json
 *   返回：{ subtitles: [{ id, lang, url, subtitleFileName, movieReleaseName, hearing_impaired }] }
 *   下载：直接 GET 条目的 url（CDN，返回 srt/zip），无 token。
 *
 * 语言代码：zho(简中)/zht(繁中)/eng(英)/... 优先中文。
 * 该服务无 SLA，带重试；返回是公共 CDN，链接有时效，随用随取。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BASE = 'https://opensubtitles-v3.strem.io/subtitles';

async function get(url, { tries = 4, timeout = 30000 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept': 'application/json,text/plain,*/*' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeout),
      });
      if (!r.ok) { lastErr = new Error(`HTTP ${r.status}`); await new Promise((res) => setTimeout(res, 1000)); continue; }
      const ct = r.headers.get('content-type') || '';
      if (/json/i.test(ct)) return { json: await r.json(), buf: null, type: ct };
      return { json: null, buf: Buffer.from(await r.arrayBuffer()), type: ct };
    } catch (e) { lastErr = e; await new Promise((res) => setTimeout(res, 1200)); }
  }
  throw lastErr || new Error('opensubtitles-v3 fetch failed');
}

const normImdb = (v) => {
  const s = String(v || '').trim();
  return s.startsWith('tt') ? s : `tt${s.replace(/\D/g, '')}`;
};

/** 搜索字幕列表。kind='movie'|'series'；剧集带 season/episode */
export async function searchOpenSubsV3({ imdbId, kind = 'movie', season = 1, episode = 1 }) {
  if (!imdbId) return [];
  const tt = normImdb(imdbId);
  const path = kind === 'series'
    ? `series/${tt}:${Number(season) || 1}:${Number(episode) || 1}.json`
    : `movie/${tt}.json`;
  const url = `${BASE}/${path}`;
  try {
    const r = await get(url);
    return Array.isArray(r.json?.subtitles) ? r.json.subtitles : [];
  } catch { return []; }
}

/** 语言优先级排序：zho/zhs(简中) > zht(繁中) > eng > 其它 */
function langRank(lang) {
  const l = String(lang || '').toLowerCase();
  if (l === 'zho' || l === 'zhs' || l === 'zh-cn') return 0;
  if (l === 'zht' || l === 'zh-tw') return 1;
  if (l.startsWith('zh')) return 2;
  if (l === 'eng' || l === 'en') return 3;
  return 9;
}

/** 下载字幕字节（返回 srt 或 zip 的 Buffer） */
export async function downloadOpenSubsV3(sub) {
  if (!sub?.url) return null;
  const r = await get(sub.url, { tries: 4, timeout: 40000 });
  return r.buf;
}

/**
 * 一步到位：按 imdbId 找中文字幕优先 → {ext,buf,name,via}
 * 返回 srt（直接）或 zip（需上层解压，ext='zip'）。
 */
export async function fetchOpenSubsV3({ imdbId, kind = 'movie', season = 1, episode = 1, langs = ['zho', 'zht', 'eng'] }) {
  const list = await searchOpenSubsV3({ imdbId, kind, season, episode });
  if (!list.length) return null;
  // 优先中文/英文，再按下载数排序
  const sorted = [...list].sort((a, b) => {
    const ra = langRank(a.lang), rb = langRank(b.lang);
    if (ra !== rb) return ra - rb;
    return (Number(b.download_count) || 0) - (Number(a.download_count) || 0);
  });
  // 只试前若干中英字幕，避免试太多
  const candidates = sorted.filter((s) => langRank(s.lang) <= 3).slice(0, 6);
  for (const sub of candidates) {
    try {
      const buf = await downloadOpenSubsV3(sub);
      if (!buf || buf.length < 200) continue;
      // 只接受纯 srt：organize.mjs 直接写字幕字节，zip 无法解析且无解压依赖。
      // 若返回 zip（PK 头）则跳过，继续找下一个 srt 字幕。
      const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
      const text = buf.toString('utf-8');
      const isSrt = /-->/.test(text) && !isZip;
      if (!isSrt) continue;
      return {
        ext: 'srt',
        buf,
        name: String(sub.subtitleFileName || sub.movieReleaseName || `${normImdb(imdbId)}.srt`).replace(/\.zip$/i, '.srt'),
        lang: sub.lang,
        id: sub.id,
        candidates: list.length,
        via: 'opensubtitles-v3',
      };
    } catch { /* 换下一个 */ }
  }
  return null;
}
