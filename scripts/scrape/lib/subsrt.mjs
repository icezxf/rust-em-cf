/**
 * 多分片字幕切割：把整片字幕按各分片时长切成 N 份，并平移时间轴。
 *
 * 为什么必须切：
 *   字幕时间轴是相对**整片**的（cd1 从 0 开始）。cd2 的播放时间也从 0 开始，
 *   所以整片字幕直接挂到 cd2 会整体偏移 cd1 的时长 → 字幕全部错位。
 *
 * 做法：
 *   按 cue 的**起始时间**归入所属分片；分片内时间 = 原时间 - 该分片起点。
 *   跨分片的 cue 截断到分片末尾（够用了，跨片字幕本来极少）。
 */

/** 解析 SRT：返回 [{start,end,text,raw}]（时间单位：毫秒） */
export function parseSrt(text) {
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const blocks = src.split(/\n{2,}/);
  const cues = [];
  const reTime = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
  for (const b of blocks) {
    const lines = b.split('\n').filter((x) => x.trim() !== '');
    if (!lines.length) continue;
    let idx = 0;
    if (/^\d+$/.test(lines[0].trim())) idx = 1;      // 序号行
    const m = (lines[idx] || '').match(reTime);
    if (!m) continue;
    const toMs = (h, mi, s, ms) => ((+h) * 3600 + (+mi) * 60 + (+s)) * 1000 + Number(String(ms).padEnd(3, '0').slice(0, 3));
    cues.push({
      start: toMs(m[1], m[2], m[3], m[4]),
      end: toMs(m[5], m[6], m[7], m[8]),
      text: lines.slice(idx + 1).join('\n'),
    });
  }
  return cues;
}

const fmt = (ms) => {
  const t = Math.max(0, Math.round(ms));
  const h = String(Math.floor(t / 3600000)).padStart(2, '0');
  const m = String(Math.floor((t % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((t % 60000) / 1000)).padStart(2, '0');
  const z = String(t % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${z}`;
};

/**
 * 按分片时长切分字幕。
 * @param {string} text  整片 SRT 文本
 * @param {number[]} durationsSec  各分片时长（秒）
 * @returns {string[]} 每片的 SRT 文本（长度 = durationsSec.length）
 */
export function splitSrt(text, durationsSec) {
  const cues = parseSrt(text);
  const n = durationsSec.length;
  if (!cues.length || n < 2) return [text];
  const bounds = [];   // 每片的 [start,end]（毫秒）
  let acc = 0;
  for (const d of durationsSec) {
    const start = acc;
    const end = acc + Math.max(1, Number(d) || 0) * 1000;
    bounds.push([start, end]);
    acc = end;
  }
  const out = Array.from({ length: n }, () => []);
  for (const c of cues) {
    // 用起始时间定位所属分片；起始落在最后一屏之后的一律丢给最后一片
    let pi = bounds.findIndex(([s, e]) => c.start >= s && c.start < e);
    if (pi < 0) pi = n - 1;
    const [bs, be] = bounds[pi];
    const s = Math.max(0, c.start - bs);
    const e = Math.min(be - bs, Math.max(s + 300, c.end - bs));   // 跨片 cue 截到本片末尾
    out[pi].push({ s, e, text: c.text });
  }
  return out.map((list) => list
    .sort((a, b) => a.s - b.s)
    .map((c, i) => `${i + 1}\n${fmt(c.s)} --> ${fmt(c.e)}\n${c.text}`)
    .join('\n\n') + (list.length ? '\n' : ''));
}
