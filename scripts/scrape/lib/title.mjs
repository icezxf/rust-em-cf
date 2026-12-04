/**
 * 从文件名/目录名解析「片名 + 年份」，剧集再解析「季 + 集」。
 * 只做常见命名，不做模糊猜测。
 */
const QUALITY = /(4k|8k|2160p|1440p|1080p|720p|480p|uhd|hdr|hd|fhd|sd|高清|超清|蓝光|国粤双语|国语|粤语|中字|中英字幕|dolby|dv|bluray|blu-ray|web-?dl|webrip|hdtv|remux|x264|x265|h265|h264|hevc|avc|aac|ac3|dts|truehd|atmos|10bit|hdr10|repack|proper|extended|remastered|remux|web|dl|hc|tc|scr|r5|v2|v3|60fps|hq)/gi;

export function parseName(input) {
  let s = String(input || "").replace(/\.[a-z0-9]{2,4}$/i, "");
  var bookTitle = '';
  // 去掉开头的 [站点/组名]、(组名)、【标签】
  s = s.replace(/^\s*(?:[\[【(（][^\]】)）]{0,24}[\]】)）]\s*)+/g, "");
  // 去掉结尾的 -站点名 / @站点名
  s = s.replace(/\s*[-@]\s*(电影天堂|人人影视|飘花|高清mp4吧|迅雷下载|磁力|BT之家)\s*$/i, "");
  const out = { title: "", year: "", season: null, episode: null };

  // QMS 的优先级：先认「标题 (年份)」这种规范结构，命中就直接用，避免过度清洗
  const strict = /^([^\[\]【】()（）]{1,80}?)\s*[\(（](\d{4})[\)）]/.exec(s);
  if (strict && strict[1].trim()) {
    out.title = strict[1].trim();
    out.year = strict[2];
    // 规范名也可能带季集，继续尝试解析
    const se0 = /\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i.exec(s);
    if (se0) { out.season = Number(se0[1]); out.episode = Number(se0[2]); }
    return out;
  }

  // 《书名号》：只有一个时直接取其中内容（QMS 同样处理）
  const bm = s.match(/《(.+?)》/);
  if (bm && (s.match(/《/g) || []).length === 1) {
    s = s.replace(bm[0], ' ');
    var bookTitle = bm[1].trim();
  }

  // 季集：S01E02 / s1e2 / 1x02 / 第3季第4集 / S01 / EP05
  const se = /\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i.exec(s);
  if (se) { out.season = Number(se[1]); out.episode = Number(se[2]); s = s.replace(se[0], " "); }
  else {
    const xe = /\b(\d{1,2})x(\d{1,3})\b/i.exec(s);   // 1x02
    if (xe) { out.season = Number(xe[1]); out.episode = Number(xe[2]); s = s.replace(xe[0], " "); }
    else {
      const ep = /\bE(?:P)?(\d{1,3})\b/i.exec(s);
      if (ep) { out.episode = Number(ep[1]); s = s.replace(ep[0], " "); }
      const sn = /\bS(\d{1,2})\b/i.exec(s);
      if (sn) { out.season = Number(sn[1]); s = s.replace(sn[0], " "); }
    }
  }
  const cn = /第\s*([0-9一二三四五六七八九十]+)\s*季/.exec(s);
  if (cn && out.season === null) out.season = cnNum(cn[1]);
  if (cn) s = s.replace(cn[0], " ");
  const cne = /第\s*([0-9一二三四五六七八九十百]+)\s*[集话話]/.exec(s);
  if (cne && out.episode === null) out.episode = cnNum(cne[1]);
  if (cne) s = s.replace(cne[0], " ");

  // 年份：(2012) / 2012 / .2012.
  const yr = /[\(\[]?\b(19\d{2}|20\d{2})\b[\)\]]?/.exec(s);
  if (yr) { out.year = yr[1]; s = s.replace(yr[0], " "); }

  s = s.replace(/[-_\s][A-Za-z0-9]{2,12}$/, (m) => (/^[-_\s](CMCT|FRDS|WiKi|HDS|HDCTV|ADWeb|QHstudIo|CHD|MySiLU|NGB|TLF|iNT|EVO|FGT|DDR|MAC|PandaQT|HONE)$/i.test(m.trim().replace(/^[-_\s]+/, '') ? m : '') ? ' ' : m));
  s = s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ');
  s = s.replace(QUALITY, " ")
    .replace(/[[\]()【】{}]/g, " ")
    .replace(/[._]+/g, " ")
    .replace(/\s*-\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // 只知道集、不知道季时，默认第 1 季（QMS 默认 SeasonNumber=1）
  if (out.episode !== null && out.season === null) out.season = 1;
  out.title = bookTitle || s;
  return out;
}

function cnNum(str) {
  const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (/^\d+$/.test(str)) return Number(str);
  if (str.length === 1) return map[str] || null;
  if (str.startsWith("十")) return 10 + (map[str[1]] || 0);
  if (str.includes("十")) {
    const [a, b] = str.split("十");
    return (map[a] || 0) * 10 + (map[b] || 0);
  }
  return null;
}
