/**
 * 从文件名/目录名解析「片名 + 年份」，剧集再解析「季 + 集」。
 * 只做常见命名，不做模糊猜测。
 */
const QUALITY = /(4k|8k|2160p|1440p|1080p|720p|480p|uhd|hdr|hd|fhd|sd|高清|超清|蓝光|国粤双语|国语|粤语|中字|中英字幕|dolby|dv|bluray|blu-ray|web-?dl|webrip|hdtv|remux|x264|x265|h265|h264|hevc|avc|aac|ac3|dts|truehd|atmos|10bit|hdr10|repack|proper|extended|remastered|remux|web|dl|hc|tc|scr|r5|v2|v3|60fps|hq)/gi;

export function parseName(input, opts = {}) {
  let s = String(input || "").replace(/\.[a-z0-9]{2,4}$/i, "");
  var bookTitle = '';
  // 去掉开头的 [站点/组名]、(组名)、【标签】
  // 只剥「像组名」的开头括号（字幕组/Raws/HD/短英文缩写），别把 [寒战] 这种真标题剥掉
  s = s.replace(/^\s*(?:[\[【(（][^\]】)）]{0,24}(?:字幕组|字幕社|压制|Raws?|RAW)[\]】)）]\s*)+/gi, "");
  // 去掉结尾的 -站点名 / @站点名
  s = s.replace(/\s*[-@]\s*(电影天堂|人人影视|飘花|高清mp4吧|迅雷下载|磁力|BT之家)\s*$/i, "");
  const out = { title: "", year: "", season: null, episode: null };
  // 兜底：标题被清空时用原始文件名（1917 / 2012 这类片名会被年份规则吃掉）
  const rawBase = String(input || "").replace(/\.[A-Za-z0-9]{2,5}$/, "").trim();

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

  // SplitTitle（QMS extract.go:201）：全角转半角，按高频分隔符切段后清洗再拼回。
  // 主要解决 [字幕组][片名][2012][1080p] 这种方括号堆叠的命名。
  s = s.replace(/【/g, '[').replace(/】/g, ']').replace(/（/g, '(').replace(/）/g, ')')
       .replace(/《/g, '<').replace(/》/g, '>').replace(/｜/g, '|').replace(/－/g, '-');
  for (const delim of ['][', ')(', '}{']) {
    if (s.split(delim).length - 1 < 3) continue;
    const segs = s.split(delim).map((x) => x.replace(/^[\[({<|\s]+|[\])}>|\s]+$/g, '').trim()).filter(Boolean);
    s = segs.join(' ');
    break;
  }

  // 电影不做季集识别（QMS: isMovie 时 Season/Episode 恒为 -1）。
  // 否则 1917 / 2012 / 沙丘2 这类片名里的数字会被当成集号吃掉。
  const isMovie = opts.kind === 'movie';
  if (!isMovie) {
  // 季集识别：完整复刻 QMS helpers/extract.go:307-322 的 12 条规则（按顺序，命中即停）
  const QMS_PATTERNS = [
    /S(\d{1,4})E[P]?(\d{1,4})/i,          // S01E01 / S01EP01 / S100E01
    /E[P]?(\d{1,3})/i,                      // E01 / EP01
    /Season\s*(\d+)\s*Episode\s*(\d+)/i,  // Season 1 Episode 1
    /(\d{1,2})x(\d{1,3})/i,                 // 1x01
    /第\s*(\d+)\s*季.*第\s*(\d+)\s*集/,     // 第1季第1集
    /第\s*(\d+)\s*集/,                     // 第1集
    /Vol[.\s]+(\d+)/i,                     // 卷号
    /\s?(\d{1,3})$/,                       // 剧名 10 / 10.mp4
    /-\s(\d{1,3})\s/,                      // - 10 xxx
    /(\d{2,4})[\s._-]4[Kk]/,               // 01 4K / 01_4K
    /\[(\d{1,3})\]/,                       // [01]
    /(\d{2,4})/,                            // 10.mkv
  ];
  for (const re of QMS_PATTERNS) {
    const m = re.exec(s);
    if (!m) continue;
    if (m.length > 2) {
      out.season = Number(m[1]); out.episode = Number(m[2]);
      s = s.replace(m[0], " ");
      break;
    }
    if (m.length === 2) {
      out.episode = Number(m[1]);
      s = s.replace(m[0], " ");
      break;
    }
  }
  // 中文季号补充（QMS 的中文规则只处理「第N集」，季单独出现时也认）
  const cn = /第\s*([0-9一二三四五六七八九十]+)\s*季/.exec(s);
  if (cn && out.season === null) out.season = cnNum(cn[1]);
  if (cn) s = s.replace(cn[0], " ");
  }

  // QMS excludeKeyword 整表（helpers/extract.go:12），用于清洗片名噪声
  const QMS_EXCLUDE = ["1080p GER", "2160p GRE", "720p", "1080p", "2160p", "4196p", "1920x1080", "1080i", "2160i", "4096i", "4kHDR", "片源", "原盘", "[8k]", "[4k]", "[2k]", "4k精品影视", "2k精品影视", "4k典藏版", "杜比视界", "杜比", "超清", "未删减", "剧场版", "4k+", "CHT", "Bilibili", "CHS-JAP", "HK", "EN", "MULTi", "VF2", "60fps", "120fps", "AAC 2.0", "AAC2.0", "HEVC", "mkv", "mp4", "AVC", "flac", "avi", "flv", "QuickIO", "Uindex", "WEBLE", "YTS.MX", "hamivideo", "AC3.", "MP2", "MPEG-2", "MPEG-4", "MPEG", "DDP5.1", "DDP 5.1", "DDP 2.0", "ddp2.0", "ddp7.1", "ddp 7.1", "DDP", "TrueHD7.1", "truehd5.1", "truehd 5.1", "truehd5", "truehd 5", "truehd", "dd5.1", "dd7.1", "dd 7.1", "DD2.0", "dd 2.0", "dd5", "dd7", "Atmos", "DTS-HD", "MA 5.1", "MA5.1", "MA.5.1", "MA 2.0", "MA2.0", "MA.2.0", "MA7.1", "MA 7.1", "MA.7.1", "5.1 BONE", "5.1BONE", "CR", "VC-1", "DOVI", "NF", "ZmWeb", "DV", "HQ", "friDay", "amzn", "CC", "DTS", "dd+", "dvd5", "Extended", "Cut", "MVSTP", "2Audios", "2Audio", "2Audios5.1", "2Audio5.1", "3Audios", "3AUDIO", "8Audios", "8Audio", "5Audios", "5Audio", "sharphd", "AAC", "GER", "MA", "FRA", "BFI", "EUR", "CN", "JP", "RU", "USA", "dd", "HDR", "HDR10", "CTRLHD", "FraMeSToR", "10bit", "IMAX", "web-dl", "uhd", "HDMA5", "BlueRay", "bluray", "blu-ray", "blue-ray", "DBD-Raws", "DBD", "WEBRIP", "DreamHD", "Remux", "ExKinoRay", "PandaQT", "CMCTV", "HDSKY", "tptv", "HDTV", "mnhd", "hhweb", "frds", "iTunes", "hybrid", "blu", "c0kE", "mteam", "carpt", "1ptba", "SupaHacka", "lpcm2.0", "lpcm 1.0", "lpcm 2.0", "lpcm1.0", "lpcm", "hdspace", "diy", "F13@", "h264", "x264", "x265", "h265", "h.264", "h.265", "x.264", "x.265", "5.1", "7.1", "2.0", "类型：剧情", "类型：动作", "类型：爱情", "类型：科幻", "类型：悬疑", "类型：恐怖", "类型：动画", "类型：家庭", "类型：儿童", "HD国语中字", "国语配音", "中文字幕", "简日双语", "繁日双语", "简繁日多语", "特效字幕", "国英多音轨", "满屏版", "国语中字", "无水印", "简繁外挂", "高码版", "高码率", "中字", "畅享版", "黄渤新片", "国粤配", "日版", "简英字幕", "简英", "简繁字幕", "简繁", "国语配音+中文字幕", "60帧率版本", "120帧率版本", "amazon", "超清修复版", "彩色修复版", "老片修复版", "超清无台标版", "超清有台标版", "默声修复版", "CCTV6-HD", "4KHDR片源", "中字畅享版", "(CR", "WEB", "KR", "CUSTOM", "remastered", "FRE"];
  // ===== 剧名清洗：移植 QMS helpers/extract.go 的清理顺序 =====
  // 1) 结尾的 [xxx]（如 [1080p]、[字幕组]）
  s = s.replace(/\s(\[[^\]]+?\])$/, " ");
  // 2) 开头的序号前缀：01. / 01、 / 01《
  s = s.replace(/^\d+(\.|、)(《)?/, " ").replace(/^\d+(《)/, " ");
  // 3) 字幕组等前缀：[xxx] / 【xxx】 / xxx组
  s = s.replace(/^\s*[\[【][^\]】]{1,20}[\]】]\s*/, " ")
       .replace(/^\s*[A-Za-z0-9]{2,12}(组|字幕组|压制组)\s*/, " ")
       .replace(/^\s*-\s*/, " ");
  // 4) 季集文字残留：第 N 集 / 第 N 季
  s = s.replace(/第\s?\d+\s?[集话話]/g, " ").replace(/第\s?\d+\s?季/g, " ");
  // 5) 常见噪声词
  // 长的优先，避免 "HDR" 先匹配把 "HDR10" 拆成 "10"
  for (const w of [...QMS_EXCLUDE].filter((x) => x && x.length >= 2).sort((a, b) => b.length - a.length)) {
    s = s.split(w).join(" ");
  }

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
  out.title = bookTitle || s || rawBase;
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
