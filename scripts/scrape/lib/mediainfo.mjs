/**
 * 媒体信息 JSON：用 ffprobe 探测视频，输出 <视频名>-mediainfo.json。
 * scan-offline.mjs 会读它补真实时长/分辨率/编码（NFO 里常缺）。
 *
 * ffprobe 需要能读到视频：Actions runner 自带 ffmpeg，
 * 这里对「可拿直链的驱动」直接用 https 探测，不做完整下载。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** 本机是否有 ffprobe */
export async function hasFfprobe() {
  try { await run('ffprobe', ['-version'], { timeout: 8000 }); return true; } catch { return false; }
}

/**
 * 探测一个 URL，返回精简后的媒体信息对象；失败返回 null。
 */
export async function probeUrl(url, { timeoutMs = 45000 } = {}) {
  if (!url) return null;
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams',
      '-analyzeduration', '10000000', '-probesize', '10000000',
      String(url),
    ], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    const j = JSON.parse(stdout || '{}');
    const fmt = j.format || {};
    const streams = j.streams || [];
    const v = streams.find((s) => s.codec_type === 'video') || {};
    const a = streams.find((s) => s.codec_type === 'audio') || {};
    const num = (x) => (x == null ? 0 : Number(x) || 0);
    return {
      file: {
        name: String(fmt.filename || ''),
        size: num(fmt.size),
        durationSec: Math.round(num(fmt.duration)),
        bitrate: num(fmt.bit_rate),
      },
      video: {
        codec: String(v.codec_name || ''),
        profile: String(v.profile || ''),
        width: num(v.width),
        height: num(v.height),
        fps: String(v.r_frame_rate || ''),
        pixFmt: String(v.pix_fmt || ''),
        bitrate: num(v.bit_rate),
      },
      audio: {
        codec: String(a.codec_name || ''),
        channels: num(a.channels),
        sampleRate: num(a.sample_rate),
        bitrate: num(a.bit_rate),
        language: String(a.tags && a.tags.language || ''),
      },
      streams: streams.map((s) => ({ type: s.codec_type, codec: s.codec_name, lang: (s.tags && s.tags.language) || '' })),
      probedAt: Math.floor(Date.now() / 1000),
    };
  } catch (e) {
    return null;
  }
}

/** 生成 JSON 文本（文件名规则与 scan-offline 的 mediainfoMap 对齐） */
export function mediainfoJson(info) {
  return JSON.stringify(info, null, 2) + '\n';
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
  const langName = (code) => {
    const c = String(code || '').toLowerCase();
    if (c === 'chi' || c === 'zho' || c === 'zh') return 'Chinese';
    if (c === 'eng' || c === 'en') return 'English';
    if (c === 'jpn' || c === 'ja') return 'Japanese';
    return code || '';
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
    if (st.codec_tag_string) o.CodecTag = String(st.codec_tag_string);
    if (tags.language) o.Language = String(tags.language);
    if (tags.language) o.DisplayLanguage = langName(tags.language);
    if (type === 'Video') {
      o.Width = num(st.width);
      o.Height = num(st.height);
      o.BitRate = num(st.bit_rate);
      o.Profile = String(st.profile || '');
      o.PixelFormat = String(st.pix_fmt || '');
      o.BitDepth = num(st.bits_per_raw_sample || st.bits_per_sample);
      o.ColorSpace = String(st.color_space || '');
      o.ColorTransfer = String(st.color_transfer || '');
      o.ColorPrimaries = String(st.color_primaries || '');
      o.ColorRange = String(st.color_range || '');
      o.Level = num(st.level);
      o.RefFrames = num(st.refs);
      if (st.width && st.height) o.AspectRatio = `${st.width}:${st.height}`;
      // HDR / 杜比视界判定（对齐 QMS 的 ExtendedVideoType / VideoRangeType 口径）
      const ct = String(st.color_transfer || '').toLowerCase();
      const sideRaw = JSON.stringify(st.side_data_list || []);
      const dovi = /dovi configuration record/i.test(sideRaw) || /^(dvh1|dvhe)$/i.test(String(st.codec_tag_string || ''));
      const hdr10plus = /smpte2094-40/i.test(sideRaw) || /hdr10\+/i.test(sideRaw);
      const hdr10 = ct === 'smpte2084';
      const hlg = ct === 'arib-std-b67';
      let extType = 'None';
      if (dovi) extType = 'DolbyVision';
      else if (hdr10plus) extType = 'Hdr10Plus';
      else if (hdr10) extType = 'Hdr10';
      else if (hlg) extType = 'HyperLogGamma';
      o.IsHDR = extType !== 'None';
      o.VideoRange = extType === 'None' ? 'SDR' : 'HDR';
      o.VideoRangeType = extType === 'None' ? 'SDR' : extType;
      if (extType !== 'None') {
        o.ExtendedVideoType = extType;
        if (dovi) {
          const dv = (st.side_data_list || []).find((x) => /DOVI configuration record/i.test(String(x.side_data_type || ''))) || {};
          const prof = num(dv.dv_profile);
          const bl = num(dv.dv_bl_signal_compatibility_id);
          const sub = prof === 8 ? (bl === 1 ? 'DoviProfile81' : bl === 4 ? 'DoviProfile84' : bl === 2 ? 'DoviProfile82' : 'DoviProfile80')
            : prof === 5 ? 'DoviProfile50' : prof === 7 ? 'DoviProfile76' : prof ? `DoviProfile${prof}0` : 'None';
          o.ExtendedVideoSubtype = sub;
          o.ExtendedVideoSubTypeDescription = sub.startsWith('DoviProfile')
            ? `Profile ${sub.replace('DoviProfile', '').split('').join('.')}`.replace(/\.$/, '')
            : 'Profile 8.1';
          o.DvVersionMajor = num(dv.dv_version_major);
          o.DvVersionMinor = num(dv.dv_version_minor);
          o.DvProfile = prof;
          o.DvLevel = num(dv.dv_level);
          o.RpuPresentFlag = num(dv.rpu_present_flag);
          o.BlPresentFlag = num(dv.bl_present_flag);
          o.ElPresentFlag = num(dv.el_present_flag);
        }
      }
    }
    if (type === 'Audio') {
      o.Channels = num(st.channels);
      o.SampleRate = num(st.sample_rate);
      o.BitRate = num(st.bit_rate);
      o.ChannelLayout = String(st.channel_layout || '');
      o.Profile = String(st.profile || '');
    }
    if (type === 'Subtitle') {
      if (tags.title) o.Title = String(tags.title);
    }
    return o;
  });

  return [{
    MediaSourceInfo: {
      Protocol: 'File',
      Type: 'Default',
      Name: name,
      Container: String(fmt.format_name || '').split(',')[0] || '',
      Size: size,
      RunTimeTicks: Math.round(secs * 10_000_000),
      Bitrate: bitrate,
      MediaStreams: mediaStreams,
    },
  }];
}
