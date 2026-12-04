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
