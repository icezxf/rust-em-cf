/**
 * 媒体信息 JSON：用 ffprobe 探测视频，输出 <视频名>-mediainfo.json。
 * scan-offline.mjs 会读它补真实时长/分辨率/编码（NFO 里常缺）。
 *
 * ffprobe 需要能读到视频：Actions runner 自带 ffmpeg。
 * 两级方案（与 QMS probe.go 一致）：
 *   1) 可拿直链时直接 https 探测；
 *   2) 直链不可用/探测失败时，用 Range 只下「头 2MB + 尾 64KB」到临时文件本地探测，
 *      再把 format.size 修正成真实大小、bit_rate 按真实 size 重算。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);

/** 本机是否有 ffprobe */
export async function hasFfprobe() {
  try { await run('ffprobe', ['-version'], { timeout: 8000 }); return true; } catch { return false; }
}

/**
 * 探测一个 URL，返回精简后的媒体信息对象；失败返回 null。
 */
export async function probeUrl(url, { timeoutMs = 90000, userAgent = '' } = {}) {
  if (!url) return null;
  // 大小片套两层探测：先小 probesize，拿不到视频流就放大重试（MKV 头部常在文件尾部/moov 较大）
  const attempts = [
    { probe: '20M', analyze: '20M' },
    { probe: '64M', analyze: '30M' },
  ];
  for (const a of attempts) {
    const info = await probeOnce(url, a, timeoutMs, userAgent);
    if (info && hasVideo(info)) return info;
  }
  return null;
}

function hasVideo(raw) {
  const v = (raw.streams || []).find((x) => x.codec_type === 'video' && Number(x.width) > 0);
  return Boolean(v);
}

async function probeOnce(url, { probe, analyze }, timeoutMs, userAgent = '') {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams',
      '-analyzeduration', analyze, '-probesize', probe,
      // 139/115 的 CDN 对默认 UA 可能直接拒绝，带上常规 UA 再试
      // 115 的直链和 UA 绑定：必须用「申请直链时」的同一个 UA，否则 403
      '-user_agent', userAgent || PROBE_UA,
      '-rw_timeout', '30000000',
      String(url),
    ], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    const j = JSON.parse(stdout || '{}');
    // 直接返回 ffprobe 原始结构（format / streams[]），交给 toEmbyMediaInfo 转换
    return j;
  } catch (e) {
    // 失败时保留一行真实原因（不再需要开关，便于排查 CDN/UA 问题）
    console.log(`     ! ffprobe 失败：${String(e.stderr || e.message || e).slice(0, 300)}`);
    return null;
  }
}

/* ---------- 直链失败时的 Range 兜底（QMS probe.go 方案 2）+ oshash ---------- */

const PROBE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const HEAD_BYTES = 2 * 1024 * 1024;
const TAIL_BYTES = 64 * 1024;
const OSHASH_CHUNK = 64 * 1024;

/**
 * OpenSubtitles Hash（QMS probe.go:275 computeOshash 同款）：
 *   hash = fileSize + Σ(头 64KB 的 LE uint64) + Σ(尾 64KB 的 LE uint64)
 * 小于 128KB 的文件不算（QMS 也返回空）。
 */
export function computeOshash(head, tail, fileSize) {
  const size = Number(fileSize) || 0;
  if (size < 2 * OSHASH_CHUNK) return '';
  let hash = BigInt(size);
  const add = (buf) => {
    if (!buf || !buf.length) return;
    for (let i = 0; i + 8 <= buf.length && i < OSHASH_CHUNK; i += 8) hash += buf.readBigUInt64LE(i);
  };
  add(head);
  add(tail);
  // 必须按 64 位回绕（Go 的 uint64 加法天然如此）。之前没截断，
  // 数值超过 2^64 后 toString(16) 会变成 20 位，跟 QMS 的 16 位对不上。
  hash &= 0xFFFFFFFFFFFFFFFFn;
  return hash.toString(16).padStart(16, '0');
}

async function fetchRange(url, range, timeoutMs = 60000, userAgent = '') {
  try {
    const r = await fetch(url, {
      headers: { Range: range, 'User-Agent': userAgent || PROBE_UA },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 只接受 206 Partial Content：若 CDN 忽略 Range 返回 200（整个文件），
    // 头部字节会变成「文件开头的一大段」、total 也拿不到，算出来的 oshash 一定是错的
    if (r.status !== 206) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) return null;
    const cr = r.headers.get('content-range') || '';
    const m = cr.match(/\/(\d+)/);
    return { buf, total: m ? Number(m[1]) : 0 };
  } catch { return null; }
}

/** 取「头 2MB + 尾 64KB」：ffprobe 兜底和 oshash 都用这份数据（QMS 同款） */
async function fetchHeadTail(url, userAgent = '', sizeHint = 0) {
  const head = await fetchRange(url, `bytes=0-${HEAD_BYTES - 1}`, 60000, userAgent);
  if (!head) return null;
  // Content-Range 缺失时用调用方给的已知大小（115 列表里有 size）
  const total = head.total || Number(sizeHint) || 0;
  let tailBuf = Buffer.alloc(0);
  if (total > HEAD_BYTES) {
    const tail = await fetchRange(url, `bytes=${Math.max(0, total - TAIL_BYTES)}-${total - 1}`, 60000, userAgent);
    if (tail) tailBuf = tail.buf;
  }
  return { headBuf: head.buf, tailBuf, total };
}

/** 截断文件探测时把 size/bit_rate 修正成真实值 */
function fixRealSize(info, realSize) {
  if (!info || !realSize) return info;
  const f = info.format || (info.format = {});
  f.size = String(realSize);
  const dur = Number(f.duration || 0);
  if (dur > 0) f.bit_rate = String(Math.round((realSize * 8) / dur));
  return info;
}

/** 用「头 2MB + 尾 64KB」本地探测（QMS 方案 2） */
async function probeFromHeadTail(ht, timeoutMs, userAgent = '') {
  if (!ht || !ht.headBuf || !ht.headBuf.length) return null;
  const blob = ht.tailBuf && ht.tailBuf.length ? Buffer.concat([ht.headBuf, ht.tailBuf]) : ht.headBuf;
  const tmp = path.join(os.tmpdir(), `mi-${process.pid}-${Date.now()}.bin`);
  fs.writeFileSync(tmp, blob);
  try {
    const info = await probeOnce(tmp, { probe: '20M', analyze: '20M' }, timeoutMs, userAgent);
    if (!info || !hasVideo(info)) return null;
    return fixRealSize(info, ht.total);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/** 头 2MB + 尾 64KB → 本地 ffprobe（对外保留） */
/**
 * 只算 oshash（不跑 ffprobe）：给多分片逐片尝试用。
 * @returns {Promise<string>} 16 位十六进制；失败返回空串
 */
export async function hashUrl(url, { userAgent = '', sizeHint = 0 } = {}) {
  if (!url) return '';
  const ht = await fetchHeadTail(url, userAgent, sizeHint);
  if (!ht) return '';
  return computeOshash(ht.headBuf, ht.tailBuf, ht.total);
}

/**
 * 统一入口：直链探测 → Range 兜底，**同时算 oshash**。
 * 返回 { info, oshash }；两者都可能为空，但 info 为空时调用方应视为探测失败。
 */
export async function probeWithFallback(url, { timeoutMs = 90000, userAgent = '', sizeHint = 0 } = {}) {
  if (!url) return { info: null, oshash: '' };
  const info = await probeUrl(url, { timeoutMs, userAgent });
  // oshash 需要文件头尾字节：无论直链探测成功与否都要取（QMS probe.go:327 也是单独取头尾算 hash）
  const ht = await fetchHeadTail(url, userAgent, sizeHint);
  const oshash = ht ? computeOshash(ht.headBuf, ht.tailBuf, ht.total) : '';
  if (info) return { info, oshash };
  console.log('     ! 直链探测失败，改用 Range 头2MB+尾64KB 本地探测');
  const fallback = ht ? await probeFromHeadTail(ht, timeoutMs, userAgent) : null;
  return { info: fallback, oshash };
}

/**
 * 生成要落盘的 mediainfo JSON 文本 —— **全项目唯一入口**。
 * 接受两种入参：
 *   · probeAndBuild 的返回值 { info:[{MediaSourceInfo}], oshash } → 只取 info
 *   · 直接传 info 数组 [{MediaSourceInfo}] → 原样
 * 返回 '' 表示没有可用数据（调用方据此跳过写文件）。
 */
export function mediainfoJson(input, { indent = 2 } = {}) {
  if (!input) return '';
  const info = input.info !== undefined ? input.info : input;
  if (!info) return '';
  try { return JSON.stringify(info, null, indent) + '\n'; } catch { return ''; }
}

/**
 * 解析 mediainfo JSON 文本 → MediaSourceInfo —— **全项目唯一入口**。
 * 兼容两种历史格式：
 *   A) [{MediaSourceInfo:{...}}]                       （日系/影视剧）
 *   B) { info:[{MediaSourceInfo:{...}}], oshash:'...' } （欧美旧版误写的包装）
 * 解析不出来返回 null。
 */
export function parseMediainfo(text) {
  let raw;
  try { raw = JSON.parse(String(text || '').trim() || 'null'); } catch { return null; }
  if (!raw) return null;
  let src = Array.isArray(raw) ? (raw[0] || null) : raw;
  if (src && src.info !== undefined && !src.MediaSourceInfo) {
    src = Array.isArray(src.info) ? (src.info[0] || null) : src.info;
  }
  if (!src || typeof src !== 'object') return null;
  return src.MediaSourceInfo || src;
}

/* ---------- 内嵌字幕识别（影视剧刮削判断是否需要外挂字幕） ---------- */

/**
 * 从探测结果 / MediaInfo 里取 MediaStreams。
 * 兼容：probeAndBuild 的 { info: [...] } 包装、Emby 数组、单个 MediaSourceInfo。
 */
export function mediaStreamsOf(input) {
  let v = input;
  if (v && !Array.isArray(v) && v.info !== undefined) v = v.info;
  if (Array.isArray(v)) v = v[0];
  if (!v || typeof v !== 'object') return [];
  if (Array.isArray(v.MediaStreams)) return v.MediaStreams;
  if (v.MediaSourceInfo && Array.isArray(v.MediaSourceInfo.MediaStreams)) return v.MediaSourceInfo.MediaStreams;
  return [];
}

const ZH_SUB_TEXT = /chinese|mandarin|cantonese|中文|中字|简体|繁体|簡體|繁體|简中|繁中|簡中|简英|繁英|双语|雙語|国语|國語|粤语|粵語|华语|華語|中/i;
const ZH_SUB_CODE = /(^|[^a-z0-9])(zh|chi|zho|cmn|yue|chs|cht|sc|tc|gb)(?![a-z0-9])/i;

/** 是否中文字幕轨（只看内嵌流；外挂文件不算）。 */
export function isChineseSubtitleStream(s) {
  if (!s || String(s.Type || '').toLowerCase() !== 'subtitle') return false;
  if (s.IsExternal === true || s.DeliveryMethod === 'External' || s.SubtitleLocationType === 'ExternalFile') return false;
  const text = [s.Language, s.DisplayLanguage, s.Title, s.DisplayTitle].filter(Boolean).join(' ');
  return ZH_SUB_TEXT.test(text) || ZH_SUB_CODE.test(text);
}

/**
 * 统计内嵌字幕轨：{ total, zh, tracks, zhTracks }。
 * 用于 scraped 时的判断：zh > 0（已有内嵌中文字幕）就不再下载外挂字幕。
 */
export function embeddedSubtitles(input) {
  const tracks = mediaStreamsOf(input).filter((s) =>
    s && String(s.Type || '').toLowerCase() === 'subtitle'
    && s.IsExternal !== true && s.DeliveryMethod !== 'External' && s.SubtitleLocationType !== 'ExternalFile');
  const zhTracks = tracks.filter(isChineseSubtitleStream);
  return { total: tracks.length, zh: zhTracks.length, tracks, zhTracks };
}

/**
 * 转换成 Emby / Jellyfin 的媒体信息结构（QMS helpers.BuildMediaInfoJSON 的做法）：
 *   [ { "MediaSourceInfo": { Size, RunTimeTicks, Bitrate, MediaStreams: [...] } } ]
 * scan-offline.mjs 正是按这个结构读取 RunTimeTicks / Size / MediaStreams。
 */
export function toEmbyMediaInfo(raw, { name = '' } = {}) {
  if (!raw) return null;
  const fmt = raw.format || {};
  const streams = raw.streams || [];
  if (!streams.length) return null;

  const num = (v) => (v === undefined || v === null ? 0 : Number(v) || 0);
  const size = num(fmt.size);
  const secs = num(fmt.duration);
  const bitrate = num(fmt.bit_rate);
  // QMS 的语言名规则：先查 Title 映射表，查不到才回退语言码。
  // 所以 Title=chs/Mandarin → Chinese Simplified，Title=简体（不在表里）→ Chinese。
  const TITLE_LANG = {
    mandarin: 'Chinese Simplified', cantonese: 'Chinese Simplified',
    chs: 'Chinese Simplified', cht: 'Chinese Traditional',
    eng: 'English', jpn: 'Japanese', kor: 'Korean',
  };
  const langName = (code, title) => {
    const t = String(title || '').toLowerCase();
    if (TITLE_LANG[t]) return TITLE_LANG[t];
    const c = String(code || '').toLowerCase();
    if (c === 'chi' || c === 'zho' || c === 'zh') return 'Chinese';
    if (c === 'cht' || c === 'zh-hant' || c === 'zh-tw' || c === 'zh-hk') return 'Chinese Traditional';
    if (c === 'eng' || c === 'en') return 'English';
    if (c === 'jpn' || c === 'ja') return 'Japanese';
    if (c === 'kor' || c === 'ko') return 'Korean';
    if (c === 'fre' || c === 'fra' || c === 'fr') return 'French';
    if (c === 'ger' || c === 'deu' || c === 'de') return 'German';
    if (c === 'spa' || c === 'es') return 'Spanish';
    if (c === 'und' || c === '') return '';   // 未知语言不写前缀（标准不显示 und）
    return code || '';
  };
  // 音轨品牌名：杜比 / DTS 用中文品牌，其余保留通用短名
  const audioBrand = (codec, spatial) => {
    if (spatial === 'DolbyAtmos') return '杜比全景声';
    if (spatial === 'DTSX') return 'DTS:X';
    const c = String(codec || '').toLowerCase();
    if (c === 'ac3') return '杜比数字';
    if (c === 'eac3') return '杜比数字+';
    if (c === 'truehd') return '杜比TrueHD';
    if (c === 'dts') return 'DTS';
    if (c === 'aac') return 'AAC';
    if (c === 'flac') return 'FLAC';
    if (c === 'opus') return 'Opus';
    if (c === 'mp3') return 'MP3';
    if (c === 'vorbis') return 'Vorbis';
    return c.toUpperCase();
  };
  // 字幕编解码显示名（QMS 用 PGSSUB/SUBRIP 这类短名）
  const subCodecName = (codec) => {
    const c = String(codec || '').toLowerCase();
    if (c === 'hdmv_pgs_subtitle' || c === 'pgssub') return 'PGS';
    if (c === 'dvd_subtitle' || c === 'dvdsub') return 'DVDSUB';
    if (c === 'subrip' || c === 'srt') return 'SRT';
    if (c === 'ass') return 'ASS';
    if (c === 'ssa') return 'SSA';
    if (c === 'mov_text') return 'TX3G';
    if (c === 'webvtt' || c === 'vtt') return 'VTT';
    return c.toUpperCase();
  };

  const mediaStreams = streams.map((st, i) => {
    const type = st.codec_type === 'video' ? 'Video' : st.codec_type === 'audio' ? 'Audio'
      : st.codec_type === 'subtitle' ? 'Subtitle' : 'EmbeddedImage';
    const tags = st.tags || {};
    const disp = st.disposition || {};
    const o = {
      Type: type,
      Index: Number.isFinite(st.index) ? st.index : i,
      Codec: String(st.codec_name || ''),
      Protocol: 'File',
      IsDefault: disp.default === 1,
      IsForced: disp.forced === 1,
      IsExternal: disp.external === 1,
    };
    // CodecTag：QMS 只在视频流写（即使值是 [0][0][0][0]），音轨/字幕不写
    if (type === 'Video' && st.codec_tag_string) o.CodecTag = String(st.codec_tag_string);
    if (tags.language) o.Language = String(tags.language);
    if (tags.language) o.DisplayLanguage = langName(tags.language, tags.title);
    if (type === 'Video') {
      o.Width = num(st.width);
      o.Height = num(st.height);
      // QMS 用流码率写视频流 BitRate；但 Range 兜底探测(头2MB+尾64KB)时 ffprobe
      // 拿不到 st.bit_rate，只有容器 format.bit_rate——此时用容器码率兜底，
      // 否则客户端媒体详情「码率」显示 0bps（角标 DV/HDR 却是对的，就是这症状）。
      const videoBr = num(st.bit_rate);
      o.BitRate = videoBr > 0 ? videoBr : num(bitrate);
      o.Profile = String(st.profile || '');
      o.PixelFormat = String(st.pix_fmt || '');
      // ffprobe 对 HEVC 10bit 常把 bits_per_raw_sample 给 0，需从 pix_fmt 兜底，
      // 否则客户端拿不到位深，「4K HDR 10 HEVC」这类显示会缺 10
      let depth = num(st.bits_per_raw_sample || st.bits_per_sample);
      if (!depth) {
        const m = String(st.pix_fmt || '').match(/p(\d{2})(?:le|be)?$/);
        if (m) depth = Number(m[1]);
        else if (/yuv420p$|yuvj420p$/.test(String(st.pix_fmt || ''))) depth = 8;
      }
      o.BitDepth = depth;
      const fps = (v) => {
        const t = String(v || '').split('/');
        if (t.length === 2 && Number(t[1])) return Math.round((Number(t[0]) / Number(t[1])) * 1000) / 1000;
        const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0;
      };
      const afr = fps(st.avg_frame_rate); const rfr = fps(st.r_frame_rate);
      if (afr) o.AverageFrameRate = afr;
      if (rfr) o.RealFrameRate = rfr;
      // 空值一律不写（QMS 省略而不是写空串）
      if (st.color_space) o.ColorSpace = String(st.color_space);
      if (st.color_transfer) o.ColorTransfer = String(st.color_transfer);
      if (st.color_primaries) o.ColorPrimaries = String(st.color_primaries);
      if (st.color_range) o.ColorRange = String(st.color_range);
      o.Level = num(st.level);
      o.RefFrames = num(st.refs);
      if (st.width && st.height && !(disp.attached_pic === 1)) {
        // QMS 写约分后的比例（封面图 attached_pic 不写）（3840:1600 → 12:5）
        const g = (a, b) => (b ? g(b, a % b) : a);
        const d = g(Number(st.width), Number(st.height)) || 1;
        o.AspectRatio = `${Number(st.width) / d}:${Number(st.height) / d}`;
      }
      // HDR / 杜比视界判定（对齐 QMS 的 ExtendedVideoType / VideoRangeType 口径）
      const ct = String(st.color_transfer || '').toLowerCase();
      const sideRaw = JSON.stringify(st.side_data_list || []);
      const tag = String(st.codec_tag_string || '').toLowerCase();
      const hdr10plus = /smpte2094-40/i.test(sideRaw) || /hdr10\+/i.test(sideRaw);
      const hdr10 = ct === 'smpte2084';
      const hlg = ct === 'arib-std-b67';
      // QMS 对 SDR 也写这三个字段（SDR / None），不是省略
      // 按标准 Emby/Jellyfin 的 VideoRange / VideoRangeType 枚举输出
      // （不再用 QMS 那种笼统的 "DolbyVision"，而是 DOVIWithHDR10 这类精确值）
      const dvCfg = (st.side_data_list || []).find((x) => /DOVI configuration record/i.test(String(x.side_data_type || ''))) || {};
      const dvProf = num(dvCfg.dv_profile);
      const dvEl = num(dvCfg.el_present_flag) === 1;
      const dvCompat = num(dvCfg.dv_bl_signal_compatibility_id);
      const dvRpu = num(dvCfg.rpu_present_flag) === 1;
      const dvBl = num(dvCfg.bl_present_flag) === 1;
      const baseRange = (hdr10 || hlg) ? 'HDR' : 'SDR';
      // 严格对齐 QMS videoRangeOf：
      //   profile 合法(5/7/8/10) 且 flag 合法(rpu=1,bl=1,compat∈{0,1,2,4,6})，或 tag 是 DV → 走 DV 判定；
      //   DV8/10 的兼容类型由 dv_bl_signal_compatibility_id 决定，不是看 color_transfer。
      const profileOK = [5, 7, 8, 10].includes(dvProf);
      const flagOK = dvRpu && dvBl && [0, 1, 2, 4, 6].includes(dvCompat);
      const tagDV = /^(dovi|dvh1|dvhe|dav1)$/.test(tag);
      let vrt;
      if ((profileOK && flagOK) || tagDV) {
        switch (dvProf) {
          case 5: vrt = 'DOVI'; break;
          case 7: vrt = 'DOVIWithEL'; break;
          case 8:
            vrt = dvCompat === 1 ? 'DOVIWithHDR10'
              : dvCompat === 4 ? 'DOVIWithHLG'
              : dvCompat === 2 ? 'DOVIWithSDR' : 'DOVIInvalid';
            break;
          case 10:
            vrt = dvCompat === 0 ? 'DOVI'
              : dvCompat === 1 ? 'DOVIWithHDR10'
              : dvCompat === 2 ? 'DOVIWithSDR'
              : dvCompat === 4 ? 'DOVIWithHLG' : 'DOVIInvalid';
            break;
          default: vrt = baseRange === 'HDR' ? 'DOVIWithHDR10' : 'DOVIWithSDR';
        }
        // 色彩空间校验：DOVIWithHDR10/EL 要求 bt2020nc+bt2020+smpte2084，
        // DOVIWithHLG 要求 arib-std-b67，不满足判 DOVIInvalid（QMS 同款）
        const expect = vrt === 'DOVIWithHLG' ? 'arib-std-b67'
          : (vrt === 'DOVIWithHDR10' || vrt === 'DOVIWithEL') ? 'smpte2084' : '';
        if (expect && vrt !== 'DOVIInvalid') {
          const cs = String(st.color_space || '').toLowerCase();
          const cp = String(st.color_primaries || '').toLowerCase();
          if (cs !== 'bt2020nc' || cp !== 'bt2020' || ct !== expect) vrt = 'DOVIInvalid';
        }
        // HDR10+ 叠加：DOVIWithHDR10 → DOVIWithHDR10Plus；DOVIWithEL → DOVIWithELHDR10Plus
        if (hdr10plus) {
          if (vrt === 'DOVIWithHDR10') vrt = 'DOVIWithHDR10Plus';
          else if (vrt === 'DOVIWithEL') vrt = 'DOVIWithELHDR10Plus';
        }
      } else if (hdr10plus) vrt = 'HDR10Plus';
      else if (hdr10) vrt = 'HDR10';
      else if (hlg) vrt = 'HLG';
      else vrt = 'SDR';
      // QMS/Emby 标准：VideoRange 是部分客户端（如中文 App）实际读「动态范围」的字段。
      // 杜比视界必须设 "DolbyVision"（不是 "HDR"），否则客户端仍显示 HDR——这正是
      // 「动态范围只显示 HDR」的根因。VideoRangeType 保留 DOVI* 供 Jellyfin 点亮角标。
      o.VideoRange = vrt.startsWith('DOVI') && vrt !== 'DOVIInvalid'
        ? 'DolbyVision'
        : (vrt === 'SDR' ? 'SDR' : 'HDR');
      o.VideoRangeType = vrt;
      if (o.VideoRange === 'HDR' || o.VideoRange === 'DolbyVision') o.IsHDR = true;
      // QMS applyEmbyVideoFields：以 VideoRangeType(vrt) 为准派生所有 DV/HDR 字段。
      const isDoviValid = vrt.startsWith('DOVI') && vrt !== 'DOVIInvalid';
      let extType;
      if (isDoviValid) extType = 'DolbyVision';
      else if (vrt === 'HDR10Plus') extType = 'Hdr10Plus';
      else if (vrt === 'HDR10') extType = 'Hdr10';
      else if (vrt === 'HLG') extType = 'HyperLogGamma';
      else extType = 'None';
      o.ExtendedVideoType = extType;
      if (isDoviValid) {
        const dv = (st.side_data_list || []).find((x) => /DOVI configuration record/i.test(String(x.side_data_type || ''))) || {};
        const prof = num(dv.dv_profile);
        const bl = num(dv.dv_bl_signal_compatibility_id);
        // Emby 标准 ExtendedVideoSubtype = DoviProfile{profile}{compat}（profile*10+compat）
        // 例：profile 8 + compat 1 → DoviProfile81（DV 8.1，最常见）。
        const sub = prof === 10 ? `DoviProfile10${bl}`
          : (prof > 0 && prof <= 9) ? `DoviProfile${prof}${bl}` : 'None';
        o.DvVersionMajor = num(dv.dv_version_major);
        o.DvVersionMinor = num(dv.dv_version_minor);
        o.DvProfile = prof;
        o.DvLevel = num(dv.dv_level);
        o.RpuPresentFlag = num(dv.rpu_present_flag);
        o.BlPresentFlag = num(dv.bl_present_flag);
        o.ElPresentFlag = num(dv.el_present_flag);
        // QMS/Emby 标准：这些字段让客户端显示「DolbyVision: Profile 8.1」角标
        o.DvBlSignalCompatibilityId = bl;
        o.ExtendedVideoSubtype = sub;
        o.ExtendedVideoSubTypeDescription = sub === 'DoviProfile50' ? 'Profile 5.0'
          : /^DoviProfile7/.test(sub) ? 'Profile 7.6'
          : /^DoviProfile8/.test(sub) ? 'Profile 8.1'
          : /^DoviProfile10/.test(sub) ? 'Profile 10.0' : '';
      }
    }
    if (type === 'Video') {
      // 与 QMS 一致：4K HDR 10 HEVC / 1080p H264
      // QMS 按宽度定档：1920x800 也算 1080p；640x360 算 SD
      const w = num(st.width);
      // 按宽度分档（VR 的 8192 宽会落到 8K；单眼 4096 的 VR 片仍是 4K 语义，靠是否 8K 由宽度决定）
      const res = w >= 7680 ? '8K' : w >= 7168 ? '7K' : w >= 5760 ? '6K' : w >= 4800 ? '5K'
        : w >= 3800 ? '4K' : w >= 2560 ? '2K' : w >= 1900 ? '1080p' : w >= 1200 ? '720p' : 'SD';
      // DisplayTitle 角标：直接用上面已算好的 o.ExtendedVideoType，保证与
      // VideoRangeType / subtype 判定完全一致（DOVIInvalid 不会误标 DV）。
      const marker = o.ExtendedVideoType === 'DolbyVision' ? 'DV'
        : o.ExtendedVideoType === 'Hdr10Plus' ? 'HDR10+'
        : o.ExtendedVideoType === 'HyperLogGamma' ? 'HLG'
        : o.ExtendedVideoType === 'Hdr10' ? 'HDR'
        : '';
      o.DisplayTitle = [res, marker, marker && o.BitDepth ? String(o.BitDepth) : '',
        String(st.codec_name || '').toUpperCase()].filter(Boolean).join(' ');
      // ===== 以下为超越 QMS 的标准字段（QMS 不写，标准 Emby 有）=====
      const cn0 = String(st.codec_name || '').toLowerCase();
      o.IsAVC = cn0 === 'h264' || cn0 === 'avc';
      const sar = String(st.sample_aspect_ratio || '');
      o.IsAnamorphic = Boolean(sar && sar !== '1:1' && sar !== '0:1');
      const sdRaw = JSON.stringify(st.side_data_list || []);
      if (/smpte2094-40/i.test(sdRaw)) o.Hdr10PlusPresentFlag = true;
      if (st.time_base) o.TimeBase = String(st.time_base);
      if (st.codec_time_base) o.CodecTimeBase = String(st.codec_time_base);
      // 手机竖拍视频：旋转角在 side_data 的 Display Matrix 里
      const rotSd = (st.side_data_list || []).find((x) => /display matrix/i.test(String(x.side_data_type || '')));
      const rot = Number((rotSd && rotSd.rotation) || (tags.rotate || 0));
      if (Number.isFinite(rot) && rot !== 0) o.Rotation = rot;
    }
    if (type === 'Audio') {
      o.Channels = num(st.channels);
      o.SampleRate = num(st.sample_rate);
      o.BitRate = num(st.bit_rate);
      o.ChannelLayout = String(st.channel_layout || '');
      if (tags.title) o.Title = String(tags.title);
      // 超越 QMS：保留 Profile（DTS-HD MA / TrueHD 等，客户端会显示）
      if (st.profile) o.Profile = String(st.profile);
      // 标准 Emby 的 AudioSpatialFormat：杜比全景声 / DTS:X
      const cnA = String(st.codec_name || '').toLowerCase();
      const prA = String(st.profile || '').toLowerCase();
      const jocA = /joc|atmos/i.test(JSON.stringify(st.side_data_list || [])) || /atmos/i.test(prA);
      if ((cnA === 'truehd' || cnA === 'eac3' || cnA === 'ac3') && jocA) o.AudioSpatialFormat = 'DolbyAtmos';
      else if (cnA === 'dts' && /\bx\b|dts.?x/i.test(prA)) o.AudioSpatialFormat = 'DTSX';
      const langA = String(tags.language || '');
      const chA = String(st.channel_layout || '') || (num(st.channels) === 6 ? '5.1' : num(st.channels) === 8 ? '7.1' : num(st.channels) === 2 ? 'stereo' : '');
      o.DisplayTitle = [langA ? langName(langA, tags.title) : '', audioBrand(cnA, o.AudioSpatialFormat), chA].filter(Boolean).join(' ');
    }
    if (type === 'Subtitle') {
      if (tags.title) o.Title = String(tags.title);
      const codecS = String(st.codec_name || '').toLowerCase();
      const isText = /^(subrip|srt|ass|ssa|mov_text|webvtt|text)$/.test(codecS);
      // 标准 Emby：IsTextSubtitleStream 是非空 bool，图形字幕也必须写 false
      o.IsTextSubtitleStream = isText;
      o.SupportsExternalStream = true;
      const langS = String(tags.language || '');
      const dispS = langS ? langName(langS, tags.title) : '';
      const cn = subCodecName(codecS);
      // 与 Emby 一致：统一为「名称 (编解码)」。title 若只是语言代码(chs/cht/eng)则改用语言名，
      // 否则会出现 "chs (PGS)" 这种不可读的显示
      const rawTitle = String(tags.title || '');
      const codeLike = /^(chs|cht|eng|jpn|kor|chi|zho|zh|und)$/i.test(rawTitle);
      const nameS = codeLike || !rawTitle ? (dispS || cn) : rawTitle;
      o.DisplayTitle = `${nameS} (${cn})`;
      // ===== 超越 QMS：字幕投递方式（内嵌流 / 外挂文件）=====
      const isExt = disp.external === 1;
      o.DeliveryMethod = isExt ? 'External' : 'Embed';
      o.SubtitleLocationType = isExt ? 'ExternalFile' : 'InternalStream';
      o.IsExternalUrl = false;
    }
    for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
    return o;
  });

  // QMS 用扩展名（mkv/mp4），ffprobe 的 format_name 是 matroska，客户端容器判断依赖这个
  const rawFmt = String(fmt.format_name || '').split(',')[0] || '';
  const container = rawFmt === 'matroska' ? 'mkv' : rawFmt === 'mov,mp4,m4a,3gp,3g2,mj2' ? 'mp4' : rawFmt;
  // ===== 超越 QMS：MediaSourceInfo 补齐标准字段 =====
  // 默认音轨/字幕轨：客户端不用自己猜（第一条可用的）
  const firstAudio = mediaStreams.find((x) => x.Type === 'Audio' && x.IsDefault) || mediaStreams.find((x) => x.Type === 'Audio');
  const firstSub = mediaStreams.find((x) => x.Type === 'Subtitle' && x.IsDefault);
  const formats = [container, ...new Set(mediaStreams.map((x) => String(x.Codec || '')).filter(Boolean))];
  return [{
    MediaSourceInfo: {
      Container: container,
      Size: size,
      RunTimeTicks: Math.round(secs * 10_000_000),
      Bitrate: bitrate,
      MediaStreams: mediaStreams,
      VideoType: 'VideoFile',
      IsRemote: true,                      // .strm 指向远端网盘
      HasSegments: false,
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      SupportsProbing: true,
      SupportsTranscoding: false,          // 本服务不转码
      DefaultAudioStreamIndex: firstAudio ? firstAudio.Index : -1,
      DefaultSubtitleStreamIndex: firstSub ? firstSub.Index : -1,
      Formats: formats,
    },
  }];
}
