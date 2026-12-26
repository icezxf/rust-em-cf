/**
 * 从文件名/目录名解析「片名 + 年份」，剧集再解析「季 + 集」。
 * 只做常见命名，不做模糊猜测。
 */
const QUALITY = /(4k|8k|2160p|1440p|1080p|720p|480p|uhd|hdr|hd|fhd|sd|高清|超清|蓝光|国粤双语|国语|粤语|中字|中英字幕|dolby|dv|bluray|blu-ray|web-?dl|webrip|hdtv|remux|x264|x265|h265|h264|hevc|avc|aac|ac3|dts|truehd|atmos|10bit|hdr10|repack|proper|extended|remastered|remux|web|dl|hc|tc|scr|r5|v2|v3|60fps|hq)/gi;

/** 文件名里的 TMDB ID：`{tmdbid-123}` / `[tmdbid=123]` / `【tmdb-123】`（QMS ExtractTmdbId） */
export function extractTmdbId(name) {
  const m = /[{\[【](?:tmdbid|tmdb)[-=](\d+)[}\]】]/i.exec(String(name || ''));
  return m ? { raw: m[0], id: Number(m[1]) } : null;
}

export function parseName(input, opts = {}) {
  let s = String(input || "").replace(/\.[a-z0-9]{2,4}$/i, "");
  var bookTitle = '';
  const out = { title: "", year: "", season: null, episode: null, tmdbId: 0 };
  // 兜底：标题被清空时用原始文件名（1917 / 2012 这类片名会被年份规则吃掉）
  const rawBase = String(input || "").replace(/\.[A-Za-z0-9]{2,5}$/, "").trim();

  // 《书名号》：只有一个时直接取其中内容（QMS 同样处理）。
  // 必须赶在「全角转半角」之前，否则 《》 已被换成 <> 就抓不到了。
  const bm = s.match(/《(.+?)》/);
  if (bm && (s.match(/《/g) || []).length === 1) {
    bookTitle = bm[1].trim();
    s = s.replace(bm[0], " ");
  }

  // 【1】全角转半角：必须最先做。否则 【字幕组】【片名】… 这种命名
  // 走不到下面的 SplitTitle，整段回退成原始文件名。
  s = toHalfWidth(s);

  // 文件名直接带 TMDB ID（`{tmdbid-123}`）时记下来并删掉标记，后面可以按 ID 直查
  const tmdbHit = extractTmdbId(s);
  if (tmdbHit) { out.tmdbId = tmdbHit.id; s = s.replace(tmdbHit.raw, ' '); }

  // QMS RemovePreExlucde（helpers/extract.go:36）的特殊正则：站点/公众号标签、CCTV6-HD、
  // 音频编码、帧率、结尾国家、「- 组名」。必须放在「标题 (年份)」规范名判定之前，
  // 否则 `公众号:xxx 寒战 (2012)` 会带着标签直接命中 strict
  for (const re of PRE_EXCLUDE) s = s.replace(re, ' ');

  // 去掉结尾的 -站点名 / @站点名
  s = s.replace(/\s*[-@]\s*(电影天堂|人人影视|飘花|高清mp4吧|迅雷下载|磁力|BT之家)\s*$/i, "");

  // 【2】QMS 的优先级：先认「标题 (年份)」这种规范结构，命中就直接用，避免过度清洗
  const strict = /^([^\[\]【】()（）]{1,80}?)\s*[\(（](\d{4})[\)）]/.exec(s);
  if (strict && strict[1].trim()) {
    out.title = strict[1].trim();
    out.year = strict[2];
    // 规范名也可能带季集，继续尝试解析
    const se0 = /\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i.exec(s);
    if (se0) { out.season = Number(se0[1]); out.episode = Number(se0[2]); }
    return out;
  }

  // 【3】SplitTitle（QMS extract.go:201）：[组][片名][2012][1080p] 这种方括号堆叠。
  // 按 ][ / )( / }{ 切段（≥3 个分隔符才切，避免误伤），段内丢「组名段」和「纯英文数字短段」
  // （FRDS / WiKi / 2160p / x264 / BluRay），年份段单独记下来留到最后一步提。
  const split = splitTitle(s, { movie: opts.kind === 'movie' });
  if (split.text !== s) s = split.text;

  // 电影不做季集识别（QMS: isMovie 时 Season/Episode 恒为 -1）。
  // 否则 1917 / 2012 / 沙丘2 这类片名里的数字会被当成集号吃掉。
  const isMovie = opts.kind === 'movie';
  if (!isMovie) {
  // 季集识别：完整复刻 QMS helpers/extract.go:307-322 的 12 条规则（按顺序，命中即停）
  const QMS_PATTERNS = [
    /S(\d{1,4})E[P]?(\d{1,4})/i,          // S01E01 / S01EP01 / S100E01
    // 「Season N Episode M」必须排在裸 E 之前：否则 Season2.Episode5 会先被
    // E5 命中只拿到集号、没拿到季号，最后兜底成第 1 季（QMS 也有这个顺序问题）
    /Season\s*(\d+)\s*Episode\s*(\d+)/i,  // Season 1 Episode 1
    /E[P]?(\d{1,3})/i,                      // E01 / EP01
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
  // 中文季号/集号补充（QMS 的中文规则只认阿拉伯 \d+，「第三季第三集」会漏掉集号）：
  // 先整体匹配「第X季…第X集」，再单独补季或集；中文数字走 cnNum。
  const cnSeason = /第\s*([0-9一二三四五六七八九十]{1,4})\s*季/;
  const cnEpisode = /第\s*([0-9一二三四五六七八九十]{1,4})\s*集/;
  const both = cnSeason.exec(s);
  const ep = cnEpisode.exec(s);
  if (both && ep && both.index !== ep.index) {
    const sv = cnNum(both[1]); const ev = cnNum(ep[1]);
    if (sv != null && out.season === null) out.season = sv;
    if (ev != null && out.episode === null) out.episode = ev;
    s = s.replace(both[0], " ").replace(cnEpisode, " ");
  } else {
    if (both) {
      const sv = cnNum(both[1]);
      if (sv != null && out.season === null) out.season = sv;
      s = s.replace(both[0], " ");
    }
    if (ep) {
      const ev = cnNum(ep[1]);
      if (ev != null && out.episode === null) out.episode = ev;
      s = s.replace(ep[0], " ");
    }
  }
  }

  // QMS excludeKeyword 整表（helpers/extract.go:12），用于清洗片名噪声
  const QMS_EXCLUDE = ["1080p GER", "2160p GRE", "720p", "1080p", "2160p", "4196p", "1920x1080", "1080i", "2160i", "4096i", "4kHDR", "片源", "原盘", "[8k]", "[4k]", "[2k]", "4k精品影视", "2k精品影视", "4k典藏版", "杜比视界", "杜比", "超清", "未删减", "剧场版", "4k+", "CHT", "Bilibili", "CHS-JAP", "HK", "EN", "MULTi", "VF2", "60fps", "120fps", "AAC 2.0", "AAC2.0", "HEVC", "mkv", "mp4", "AVC", "flac", "avi", "flv", "QuickIO", "Uindex", "WEBLE", "YTS.MX", "hamivideo", "AC3.", "MP2", "MPEG-2", "MPEG-4", "MPEG", "DDP5.1", "DDP 5.1", "DDP 2.0", "ddp2.0", "ddp7.1", "ddp 7.1", "DDP", "TrueHD7.1", "truehd5.1", "truehd 5.1", "truehd5", "truehd 5", "truehd", "dd5.1", "dd7.1", "dd 7.1", "DD2.0", "dd 2.0", "dd5", "dd7", "Atmos", "DTS-HD", "MA 5.1", "MA5.1", "MA.5.1", "MA 2.0", "MA2.0", "MA.2.0", "MA7.1", "MA 7.1", "MA.7.1", "5.1 BONE", "5.1BONE", "CR", "VC-1", "DOVI", "NF", "ZmWeb", "DV", "HQ", "friDay", "amzn", "CC", "DTS", "dd+", "dvd5", "Extended", "Cut", "MVSTP", "2Audios", "2Audio", "2Audios5.1", "2Audio5.1", "3Audios", "3AUDIO", "8Audios", "8Audio", "5Audios", "5Audio", "sharphd", "AAC", "GER", "MA", "FRA", "BFI", "EUR", "CN", "JP", "RU", "USA", "dd", "HDR", "HDR10", "CTRLHD", "FraMeSToR", "10bit", "IMAX", "web-dl", "uhd", "HDMA5", "BlueRay", "bluray", "blu-ray", "blue-ray", "DBD-Raws", "DBD", "WEBRIP", "DreamHD", "Remux", "ExKinoRay", "PandaQT", "CMCTV", "HDSKY", "tptv", "HDTV", "mnhd", "hhweb", "frds", "iTunes", "hybrid", "blu", "c0kE", "mteam", "carpt", "1ptba", "SupaHacka", "lpcm2.0", "lpcm 1.0", "lpcm 2.0", "lpcm1.0", "lpcm", "hdspace", "diy", "F13@", "h264", "x264", "x265", "h265", "h.264", "h.265", "x.264", "x.265", "5.1", "7.1", "2.0", "类型：剧情", "类型：动作", "类型：爱情", "类型：科幻", "类型：悬疑", "类型：恐怖", "类型：动画", "类型：家庭", "类型：儿童", "HD国语中字", "国语配音", "中文字幕", "简日双语", "繁日双语", "简繁日多语", "特效字幕", "国英多音轨", "满屏版", "国语中字", "无水印", "简繁外挂", "高码版", "高码率", "中字", "畅享版", "黄渤新片", "国粤配", "日版", "简英字幕", "简英", "简繁字幕", "简繁", "国语配音+中文字幕", "60帧率版本", "120帧率版本", "amazon", "超清修复版", "彩色修复版", "老片修复版", "超清无台标版", "超清有台标版", "默声修复版", "CCTV6-HD", "4KHDR片源", "中字畅享版", "(CR", "WEB", "KR", "CUSTOM", "remastered", "FRE"];
  // ===== 剧名清洗：移植 QMS helpers/extract.go 的清理顺序 =====
  // 1) 结尾的 [xxx]（如 [1080p]、[字幕组]）
  s = s.replace(/\s(\[[^\]]+?\])$/, " ");
  // 2) 开头的序号前缀：01. / 01、 / 01《
  s = s.replace(/^\d+(\.|、)(《)?/, " ").replace(/^\d+(《)/, " ");
  // 3) 组名前缀：只剥「像组名」的开头括号，别把 [寒战] 这种真片名剥掉
  //    a) 括号里带明确组名关键词（字幕组/字幕社/压制/Raws/RAW）
  //    b) 括号里是纯英文短词，且后面还有中文正文（[FRDS] 寒战 / [HDSky] 流浪地球）
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(new RegExp(`^\\s*[\\[(][^\\]()]{0,24}(?:${GROUP_WORDS})[\\])]\\s*`, 'gi'), " ")
         .replace(/^\s*[\[(]([A-Za-z][A-Za-z0-9._\-]{0,11})[\])]\s*(?=[\s\S]*[\u4e00-\u9fff])/, " ");
    if (s === before) break;
  }
  s = s.replace(/^\s*[A-Za-z0-9]{2,12}(组|字幕组|压制组)\s*/, " ")
       .replace(/^\s*-\s*/, " ");
  // 4) 季集文字残留：第 N 集 / 第 N 季 / Season N（整季目录名）
  s = s.replace(/第\s?\d+\s?[集话話]/g, " ").replace(/第\s?\d+\s?季/g, " ")
       .replace(/\bSeason\s*\d{1,2}\b/gi, " ");
  // 片源分类前缀：「美剧 斯巴达克斯 亚述家族」「日剧 ...」「国产剧 ...」等，
  // QMS finalProcess 取首段会把「美剧」当剧名（实测匹配到「假面骑士ZZZ」）。
  s = s.replace(/^\s*(?:美剧|日剧|韩剧|国产剧|港剧|台剧|泰剧|英剧|欧美剧|日番|国漫|动漫|纪录片|综艺|电视剧|电影)\s+/, " ");
  // 5) 常见噪声词
  // 长的优先，避免 "HDR" 先匹配把 "HDR10" 拆成 "10"
  for (const w of [...QMS_EXCLUDE].filter((x) => x && x.length >= 2).sort((a, b) => b.length - a.length)) {
    s = s.split(w).join(" ");
  }

  // 年份：(2012) / 2012 / .2012.
  // SplitTitle 已确认过「哪一段是年份」时直接用，不再从标题里挖（1917 这类片名会被吃掉）
  if (split.locked && split.year) {
    out.year = split.year;
  } else {
    // QMS extract.go:528：支持「1999年」写法（年后缀），同时兼容 (2012) / 2012 / .2012.
    const yr = /[\(\[]?\b(19\d{2}|20\d{2})\b(?:年|[\)\]]?)/.exec(s);
    if (yr) { out.year = yr[1]; s = s.replace(yr[0], " "); }
    else if (split.year) out.year = split.year;
  }

  // QMS finalProcess（extract.go:714-781）：
  // 单个 . / - / _ 分隔且含中文 → 取首段；
  // 含中文且被切成 ≥2 段（中英混合或纯中文多段）→ 取首段
  // （剧名通常是第一段，后面是集标题/演讲人等）
  const cut = (str, sep) => {
    if (str.split(sep).length === 2 && /[\u4e00-\u9fff]/.test(str)) return str.split(sep)[0];
    return str;
  };
  for (const sep of ['.', '-', '_']) s = cut(s, sep);
  // 只有「首段本身含中文」才取首段：纯中文多段 / 中文名+英文附加词；
  // 若首段是 [FRDS] 这类组名（不含中文），交给后面的组名剥离流程处理，不能在这里截断
  const segs0 = s.split(/\s+/);
  if (segs0.length >= 2 && /[\u4e00-\u9fff]/.test(segs0[0])) {
    // 中英混合（中文名 The Crazy Stone）与纯中文多段都取首段；
    // 但「寒战 2012」这种中文名+纯数字年份已被上面年份提取删掉，不受影响
    s = segs0[0];
  }

  s = s.replace(/[-_\s][A-Za-z0-9]{2,12}$/, (m) => (/^[-_\s](CMCT|FRDS|WiKi|HDS|HDCTV|ADWeb|QHstudIo|CHD|MySiLU|NGB|TLF|iNT|EVO|FGT|DDR|MAC|PandaQT|HONE)$/i.test(m.trim().replace(/^[-_\s]+/, '') ? m : '') ? ' ' : m));
  s = s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ');
  s = s.replace(QUALITY, " ")
    .replace(/[[\](){}<>【】]/g, " ")
    .replace(/[._]+/g, " ")
    .replace(/\s*-\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // 只知道集、不知道季时，默认第 1 季（QMS 默认 SeasonNumber=1）
  if (out.episode !== null && out.season === null) out.season = 1;
  // 《》里的内容只在「其余部分洗不出标题」时才用（QMS extract.go:107 的条件）：
  // 否则 `沙丘2 《幕后花絮》 2024` 会被当成片名「幕后花絮」
  const cleaned = s && !/^[\d\s\-_.]+$/.test(s) ? s : '';
  out.title = cleaned || bookTitle || s || rawBase;
  return out;
}

/**
 * 全角 → 半角（SplitTitle 前必须先做）：
 * 【】《》 不在全角 ASCII 区，单独映射；其余走 U+FF01-FF5E 整体减 0xFEE0。
 */
function toHalfWidth(str) {
  return String(str || '')
    .replace(/【/g, '[').replace(/】/g, ']')
    .replace(/《/g, '<').replace(/》/g, '>')
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

// 组名/站点关键词：切段丢弃、开头括号剥离共用一份，避免两处口径不一致
const GROUP_WORDS = '字幕组|字幕社|字幕|压制|压片|发布组|制作组|汉化组|翻译组|资源组|影视组|高清组|Raws?|RAW|rip组|人人影视|电影天堂|飘花|BT之家|高清mp4吧|迅雷下载';
// QMS RemovePreExlucde 的 preExclucdePatterns 移植（站点名 / CCTV6-HD / 音频编码 / 帧率 / 国家尾巴 /
// 结尾「- 组名」）；`-` 尾巴只在前面还剩标题时才删，避免把整串删空
const PRE_EXCLUDE = [
  // 发布组/站点前缀：如 [高清剧集网发布 www.BBHDTV.com]、[更多高清电影访问 www.BBSDDS.com]。
  // 不清理的话 SplitTitle 会把「剧集网发布 / 更多 电影访问」当片名（实测黑暗之心 S1/S2 无匹配）。
  /\[[^\]]{0,40}(?:发布|访问|出品|制作|整理)[^\]]{0,60}\]/gi,
  /\[[^\]]{0,30}(?:www\.)?[A-Za-z0-9-]+\.(?:com|net|org|cc|tv)[^\]]{0,30}\]/gi,
  // 集数/字幕标签段：[全6集] [简繁英字幕] [简繁中字] 等，不属片名
  /\[[^\]]{0,6}全\s*\d+\s*集[^\]]{0,10}\]/gi,
  /\[[^\]]{0,12}(?:简繁英|简繁|简英|繁英|双语|中字|字幕)[^\]]{0,12}\]/gi,
  // 全角已转半角，所以这里匹配 [公众号:xxx]，前后括号可有可无
  /\[?公众号\s*[:：][^\]\s]{0,40}\]?/gi,
  /CCTV\s*\d+\s*-?\s*HD/gi,
  /\b(?:LPCM|TRUEHD|DDP|DD|AAC|PCM)\s*\.?\s*\d\.?\d?/gi,
  /\bMA\.?\d\.\d/gi,
  /\bH\.?26[45]\b/gi,
  /\b[A-Za-z0-9]{4,10}\s?-?\s?(?:HD|PT)\b/gi,
  /\bPT[A-Za-z0-9]{4,10}\b/gi,
  /\d{2}\s?fps/gi,
  /\s(?:日本|德国|英国|美国|韩国)\s*$/gi,
];

const SEG_GROUP = new RegExp(`(${GROUP_WORDS})`, 'i');
const SEG_ASCII = /^[A-Za-z0-9.\-]{2,12}$/;
const SEG_YEAR = /^(19\d{2}|20\d{2})$/;
// 切段里必须保留的 ASCII 段：季集标记、2-3 位集号，别被「纯英文数字短段」规则误杀
const SEG_KEEP = /(S\d{1,4}[.\s_-]*E[P]?\d{1,4}|E[P]?\d{1,4}\b|\d{1,2}x\d{1,3}|Season|Episode|Vol[.\s]*\d)/i;

/**
 * SplitTitle（QMS extract.go:201 的移植版）：
 * [FRDS][寒战][2012][1080p][BluRay] → 寒战 + 年份 2012
 * 只有出现 ≥3 次的 ][ / )( / }{ 才切，避免误伤正常命名。
 * 返回 { text, year, locked }：locked=true 表示 year 是确认过的年份段。
 */
function splitTitle(str, opts = {}) {
  const res = { text: str, year: '', locked: false };
  // 剧集里裸的 2-3 位数字多半是集号（[组][龙族][03][1080p]），电影不做季集识别就不留
  const keepEpNum = !opts.movie;
  // QMS extract.go:228-241：没有 ][/)(/}{ 堆叠时，按出现次数最多的
  // 空格 / . / _ / - / / / |（≥2 次）切段；这样 `片名.年份.分辨率` 这类
  // 不规则命名也能正确取到标题，而不是整串保留。
  // 有方括号/书名号标记的命名走原有清洗链（组名前缀剥离依赖它），回退分段只处理
  // 纯「片名.年份.分辨率」这类没有方括号的不规则命名，避免误伤 [FRDS] 寒战 (2012)
  const hasBrackets = /[\[\]【】()]/.test(str);
  if (!hasBrackets && !['][', ')(', '}{'].some((d) => str.split(d).length - 1 >= 3)) {
    let best = '', bestN = 1;
    for (const d of [' ', '.', '_', '-', '/', '|']) {
      const n = str.split(d).length - 1;
      if (n >= 2 && n > bestN) { bestN = n; best = d; }
    }
    if (best) {
      const segs = [];
      const years = [];
      for (const raw of str.split(best)) {
        const seg = raw.trim();
        if (!seg) continue;
        if (SEG_GROUP.test(seg)) continue;
        if (SEG_YEAR.test(seg)) { years.push(seg); continue; }
        // 只丢「明确的」技术标记（分辨率/编码/组名），不要把普通英文单词
        // （House / of / the / Dragon）当噪声丢掉——那是合法片名
        const isTech = /^(?:4k|8k|2160p|1080p|720p|480p|uhd|hdr\+?|bluray|blu-ray|x264|x265|h264|h265|hevc|aac|dts|remux|webrip|web-dl|hdtv|10bit|proper|repack|extended|remastered)$/i.test(seg);
        if (isTech) continue;
        segs.push(seg);
      }
      if (years.length) { res.year = years[years.length - 1]; res.locked = true; }
      if (segs.length) res.text = segs.join(' ');
      // 注意：不能在这里 return！已有的组名前缀剥离 / QUALITY 去噪 / 书名号等
      // 清洗流程还要继续跑（[FRDS] 寒战 (2012) 这类命名依赖它们）。
      // 只把分段结果写进 res.text，外层会用它替换 s 后继续清洗。
    }
  }
  for (const delim of ['][', ')(', '}{']) {
    if (str.split(delim).length - 1 < 3) continue;
    const segs = [];
    const years = [];
    const dropped = [];
    for (const raw of str.split(delim)) {
      const seg = raw.replace(/^[\[({<|\s]+|[\])}>|\s]+$/g, '').trim();
      if (!seg) continue;
      // 含明确组名的段直接丢（字幕组 / DBD-Raws）
      if (SEG_GROUP.test(seg)) continue;
      if (keepEpNum && /^\d{1,3}$/.test(seg)) { segs.push(seg); continue; }
      if (SEG_ASCII.test(seg) && !/[\u4e00-\u9fff]/.test(seg) && !SEG_KEEP.test(seg)) {
        if (SEG_YEAR.test(seg)) years.push(seg);
        else dropped.push(seg);   // FRDS / WiKi / 2160p / x264 / BluRay
        continue;
      }
      segs.push(seg);
    }
    if (years.length) {
      // 约定「标题在前、年份在后」：末尾那个是发行年，多出来的留作标题兜底
      res.year = years[years.length - 1];
      res.locked = true;
      for (const y of years.slice(0, -1)) segs.push(y);
    }
    // 段全被丢光（如 [Group][Coco][2017]）时，把非首段的英文段当标题兜底：
    // 首段通常是组名，后面才是片名
    if (!segs.length && dropped.length > 1) segs.push(dropped[1]);
    res.text = segs.join(' ');
    break;
  }
  return res;
}

/** 从季目录名取季号：Season 3 / Season 03 / 第3季 / S03（QMS：文件名取不到季号时的第二优先级） */
export function seasonFromName(name) {
  const str = String(name || '');
  const m = /Season\s*0*(\d{1,2})(?!\d)/i.exec(str)
    || /第\s*(\d+)\s*季/.exec(str)
    || /(?:^|[^A-Za-z0-9])S0*(\d{1,2})(?!\d)/.exec(str);
  return m ? Number(m[1]) : null;
}

/** 文件名里是否自带季号（自带就以文件名为准，别被目录名覆盖） */
export function hasExplicitSeason(name) {
  return /S\d{1,4}[.\s_-]*E[P]?\d{1,4}|Season\s*\d+|第\s*\d+\s*季|(\d{1,2})x\d{1,3}/i.test(String(name || ''));
}

/** 季目录名（`Season 03` / `S3` / `第3季`）——不能当剧名参与 TMDB 搜索。
 *  parseName("Season 03") 会解析成 title "Season"，实测搜到 "Open Season: Call of Nature"
 *  （2026-12-25：H黑镜 的集全被识别成 Open Season）。 */
export function isSeasonDirName(name) {
  const t = String(name || '').trim();
  return /^(?:Season|S)\s*\d{1,2}\b/i.test(t) || /^第\s*\d+\s*季/.test(t);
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
