/**
 * 整理（洗版）命名：目录名 / 电影文件名 / 剧集集文件名。
 *
 * 口径对齐 QMS（docs/reference/scrape-rename-templates.md、frontend AppScrapePathForm 默认值），
 * 产物同时符合 Emby 的识别习惯：
 *   电影：  <目标根>/片名 (年份)/片名 (年份).mkv
 *   剧集：  <目标根>/剧名 (年份)/Season N/剧名 - S01E02 - 第 2 集.mkv
 *
 * 回退规则（与 QMS 一致）：
 *   - 模板留空 = 用默认模板
 *   - 渲染结果为空 = 保留源名称（目录名 → 源目录名 → 视频名；文件名 → 视频名）
 */

export const DEFAULT_FOLDER_TEMPLATE = '{title} ({year})';
export const DEFAULT_MOVIE_FILE_TEMPLATE = '{title} ({year})';
export const DEFAULT_TV_FILE_TEMPLATE = '{title} - {season_episode} - 第 {episode_number} 集';

const pad2 = (n) => String(Number(n)).padStart(2, '0');

/** 去掉扩展名（只认最后一段，避免 1080p 这类被当扩展名） */
export function stripExt(name) {
  const s = String(name || '');
  return s.replace(/\.[A-Za-z0-9]{2,5}$/, '');
}

/** 模板变量取值（QMS 旧语法单花括号，名字与取值保持一致） */
export function templateVars(meta = {}, kind = 'movie') {
  const m = meta || {};
  const year = String(m.date || m.year || '').slice(0, 4);
  const rawActors = Array.isArray(m.actors) ? m.actors : (m.actors ? String(m.actors).split(/[\/,]/) : []);
  const names = rawActors.map((a) => (typeof a === 'string' ? a : (a && (a.name || a.Name)) || '')).filter(Boolean);
  // QMS renderTemplate：{actor}=≤3人用逗号连接, >3人「多人作品」；
  // {actors}=1人名字, 2-5人「多人作品/名, 名」, >5人「多人作品/前5人, …等N人」
  const actorDir = names.length === 0 ? '未知演员' : (names.length <= 3 ? names.join(',') : '多人作品');
  let allActorsPath;
  if (names.length === 0) allActorsPath = '未知演员';
  else if (names.length === 1) allActorsPath = names[0];
  else {
    const head = names.slice(0, 5);
    const suffix = names.length > 5 ? `等${names.length}人` : '';
    allActorsPath = `多人作品/${head.join(', ')}${suffix}`;
  }

  const season = m.season == null ? null : Number(m.season);
  const episode = m.episode == null ? null : Number(m.episode);
  const hasSE = Number.isFinite(season) && Number.isFinite(episode) && season !== null && episode !== null;

  const vars = {
    title: m.title || '',
    year,
    original_title: m.originalTitle || '',
    original_name: m.originalName || '',
    code: m.code || '',
    num: m.code || '',
    studio: m.studio || '',
    label: m.label || '',
    actors: allActorsPath,
    actor: actorDir,
    tmdb_id: m.tmdbId ? `{tmdbid-${m.tmdbId}}` : '',
    resolution: String(m.resolution || '').replace(/^-/, ''),
    resolution_level: m.resolutionLevel || '',
    season_number: Number.isFinite(season) && season !== null ? String(season) : '',
    episode_number: Number.isFinite(episode) && episode !== null ? String(episode) : '',
    season_episode: hasSE ? `S${pad2(season)}E${pad2(episode)}` : '',
    episode_name: m.episodeName || '',
  };
  // 电影没有季集概念（QMS：当前类型不支持的变量按取不到值处理）
  if (kind !== 'tv') {
    vars.season_number = '';
    vars.episode_number = '';
    vars.season_episode = '';
    vars.episode_name = '';
  }
  return vars;
}

/**
 * 命名模板渲染。
 *
 * 支持三种写法（与 QMS 对齐，但只做「命名」用得到的子集）：
 *   1. 旧语法单花括号：`{title} ({year})`（取不到的变量原样保留，QMS 行为）
 *   2. 新语法变量：`{{ title }}`、`{{ title|upper }}`、`{{ year|default:"未知" }}`
 *   3. 新语法条件：`{% if year %} ({year}){% endif %}`、`{% elif %}`、`{% else %}`、
 *      `{% if not year %}`、`{% if season_number == "3" %}`、`and` / `or`
 *
 * 不支持（也不影响命名）：`{% for %}`（整块跳过）、Pongo2 的全量过滤器，
 * 以及 Pongo2 默认的 HTML 转义（`A&B` 我们保持原样，文件名里不该出现 `&amp;`）。
 */
export function renderTemplate(tpl, vars) {
  const t = String(tpl || '');
  if (!t.includes('{%')) return substitute(t, vars);
  const tokens = t.split(/(\{%[\s\S]*?%\})/).filter((x) => x !== '');
  return renderTokens(tokens, 0, vars, []).out;
}

/** 只做变量替换：`{{ expr }}` 与 `{var}` */
function substitute(text, vars) {
  return String(text || '')
    .replace(/\{\{\s*([\s\S]*?)\s*\}\}/g, (whole, expr) => {
      const v = evalValue(expr, vars);
      return v === undefined ? whole : String(v);
    })
    .replace(/\{([a-z_]+)\}/g, (whole, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : whole);
}

const TAG_RE = /^\{%\s*(\w+)\s*([\s\S]*?)%\}$/;

function renderTokens(tokens, start, vars, endTags) {
  let out = '';
  let i = start;
  while (i < tokens.length) {
    const tk = tokens[i];
    const m = TAG_RE.exec(tk);
    if (m) {
      const name = m[1].toLowerCase();
      if (endTags.includes(name)) return { out, i };
      if (name === 'if') {
        const r = renderIf(tokens, i, vars);
        out += r.out;
        i = r.i;
        continue;
      }
      if (name === 'for') {            // 不支持 for：整块跳过，不输出内容
        let depth = 0;
        i += 1;
        while (i < tokens.length) {
          const t2 = TAG_RE.exec(tokens[i]);
          if (t2) {
            const n2 = t2[1].toLowerCase();
            if (n2 === 'for') depth++;
            else if (n2 === 'endfor') { if (depth === 0) { i += 1; break; } depth--; }
          }
          i += 1;
        }
        continue;
      }
      i += 1;                          // 未知标签（endif/else 等）直接忽略
      continue;
    }
    out += substitute(tk, vars);
    i += 1;
  }
  return { out, i };
}

function renderIf(tokens, start, vars) {
  const head = TAG_RE.exec(tokens[start]);
  const branches = [{ cond: head ? head[2] : '', body: [] }];
  let cur = branches[0];
  let depth = 0;
  let i = start + 1;
  for (; i < tokens.length; i++) {
    const m = TAG_RE.exec(tokens[i]);
    if (m) {
      const name = m[1].toLowerCase();
      if (name === 'if') { depth++; cur.body.push(tokens[i]); continue; }
      if (name === 'endif') {
        if (depth === 0) { i += 1; break; }
        depth--; cur.body.push(tokens[i]); continue;
      }
      if (depth === 0 && (name === 'else' || name === 'elif')) {
        cur = { cond: name === 'elif' ? m[2] : null, body: [] };
        branches.push(cur);
        continue;
      }
    }
    cur.body.push(tokens[i]);
  }
  for (const b of branches) {
    if (b.cond === null || evalCondition(b.cond, vars)) {
      return { out: renderTokens(b.body, 0, vars, []).out, i };
    }
  }
  return { out: '', i };
}

/** 拆 `a or b or c`（只按第一层，不做括号） */
function splitTopLevel(expr, sep) {
  const parts = [];
  let rest = expr;
  for (;;) {
    const idx = rest.indexOf(sep);
    if (idx < 0) { parts.push(rest); break; }
    parts.push(rest.slice(0, idx));
    rest = rest.slice(idx + sep.length);
  }
  return parts;
}

function evalCondition(expr, vars) {
  const e = String(expr || '').trim();
  if (!e) return false;
  const ors = splitTopLevel(e, ' or ');
  if (ors.length > 1) return ors.some((p) => evalCondition(p, vars));
  const ands = splitTopLevel(e, ' and ');
  if (ands.length > 1) return ands.every((p) => evalCondition(p, vars));
  if (/^not\s+/i.test(e)) return !evalCondition(e.replace(/^not\s+/i, ''), vars);
  const cmp = /^(.*?)\s*(==|!=)\s*(.*)$/.exec(e);
  if (cmp) {
    const l = String(evalValue(cmp[1], vars) ?? '');
    const r = String(evalValue(cmp[3], vars) ?? '');
    return cmp[2] === '==' ? l === r : l !== r;
  }
  const v = evalValue(e, vars);
  if (Array.isArray(v)) return v.length > 0;
  return Boolean(v && String(v).trim());
}

/** 取值：变量名 / 字面量 / 带过滤器 */
function evalValue(token, vars) {
  const t = String(token || '').trim();
  if (!t) return '';
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(t)) return t;
  const parts = t.split('|').map((x) => x.trim()).filter(Boolean);
  const name = parts[0];
  let v = Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined;
  for (const f of parts.slice(1)) v = applyFilter(v, f);
  return v;
}

function applyFilter(value, spec) {
  const m = /^(\w+)\s*(?::\s*["']?([\s\S]*?)["']?)?$/.exec(spec);
  const name = (m ? m[1] : spec).toLowerCase();
  const arg = m ? m[2] : '';
  const s = value === undefined || value === null ? '' : String(value);
  switch (name) {
    case 'safe': return value;                 // 不做 HTML 转义，原样输出
    case 'upper': return s.toUpperCase();
    case 'lower': return s.toLowerCase();
    case 'title': return s.replace(/\b\w/g, (c) => c.toUpperCase());
    case 'capfirst': return s.charAt(0).toUpperCase() + s.slice(1);
    case 'trim': return s.trim();
    case 'default': return s.trim() ? value : String(arg || '');
    default: return value;                     // 未知过滤器当没写
  }
}

/** 渲染后的收尾：清空括号、清「第 集」这类缺号残留、压缩空白与多余连字符 */
export function tidy(name) {
  return String(name || '')
    .replace(/\(\s*\)|（\s*）|\[\s*\]|【\s*】/g, '')
    .replace(/第\s*集/g, '')
    .replace(/\s*-\s*-+\s*/g, ' - ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-_]+|[\s\-_]+$/g, '')
    .trim();
}

/**
 * 路径段清洗（QMS SanitizePathSegments + 我们原有的非法字符替换）：
 * 按 / \ 逐层丢弃空层、`.`、`..`；半角 : * ? " < > | 换成 _；全角「：」保留（与 QMS 产物同名）。
 */
export function sanitizeName(name) {
  return String(name || '')
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => s.replace(/[:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('/');
}

/**
 * 计算一条整理结果的全部名称。
 * @param {object} o
 * @param {'movie'|'tv'} o.kind
 * @param {object} o.meta        TMDB 元数据（title/date/season/episode/episodeName…）
 * @param {object} o.pathCfg     刮削路径配置（folderTemplate/fileTemplate/removeWords…）
 * @param {string} o.sourceName  源目录名或视频文件名（回退用）
 * @param {boolean} o.isDir      候选是不是目录
 * @returns {{folderName:string, fileBase:string, seasonDir:string, seasonNfo:string}}
 */
/** QMS 同款：分辨率后缀（-4K）与特殊后缀（- [无码破解]） */
/**
 * QMS probe.go:502 classifyResolution：按 max(w,h) 分级，每部片都有值。
 * {resolution} 路径层与文件名后缀都用它（之前只认文件名里的 4K/8K，1080p 会变空）。
 */
export function classifyResolution(w, h) {
  const W = Number(w) || 0;
  const H = Number(h) || 0;
  if (!W && !H) return '';
  const base = H > W ? H : W;
  if (base >= 7680) return '8K';
  if (base >= 7168) return '7K';
  if (base >= 5760) return '6K';
  if (base >= 4800) return '5K';
  if (base >= 3840) return '4K';
  if (base >= 2560) return '2K';
  if (base >= 1920) return '1080p';
  if (base >= 1280) return '720p';
  if (base >= 854) return '480p';
  return `${base}p`;
}

export function resolutionSuffix(res) {
  const r = String(res || '').toUpperCase();
  return ['4K','5K','6K','7K','8K'].includes(r) ? `-${r}` : '';
}
export function mediaSpecialSuffix(meta = {}) {
  const tags = [...(meta.tags || []), ...(meta.extraTags || [])].map((x) => String(x || ''));
  const unc = tags.some((t) => /无码|無碼/.test(t)) || meta.isUncensored === true;
  const leak = tags.some((t) => /流出/.test(t));
  const crack = tags.some((t) => /破解/.test(t));
  let s = '';
  if (unc) s = crack ? '无码破解' : (leak ? '无码流出' : '无码');
  else if (leak) s = '流出';
  else if (crack) s = '破解';
  return s ? `-[${s}]` : '';
}

export function buildNames({ kind = 'movie', meta = {}, pathCfg = {}, sourceName = '', isDir = false } = {}) {
  const isTv = kind === 'tv';
  const isScreenMedia = isTv || kind === 'movie';
  const m = meta || {};
  const vars = templateVars(m, kind);
  // AV/欧美：QMS 同款命名后缀（分辨率 + 无码/流出/破解），影视不加
  const nameSuffix = (kind === 'av' || kind === 'west')
    ? resolutionSuffix(m.resolution) + mediaSpecialSuffix(m) : '';

  // removeWords：先把配置里的噪声词按空格切掉（沿用旧行为）
  const cleaned = (v) => {
    let s = String(v || '');
    for (const w of String(pathCfg.removeWords || '').split(/[,，]+/).map((x) => x.trim()).filter(Boolean)) {
      if (w) s = s.split(w).join(' ');
    }
    return s;
  };

  const folderTpl = String(pathCfg.folderTemplate || pathCfg.naming || '').trim()
    // 目录模板默认值：日系/欧美统一用 {code}（按用户要求）。
    // 注：QMS 前端 aven 的默认是 {title}，这里刻意选 {code}——
    // 欧美没有官方番号，code 为「片商-日期」（如 VR Bangers-20231124），稳定且能去重排序。
    || (isScreenMedia ? DEFAULT_FOLDER_TEMPLATE : '{resolution}/{actors}/{code}');
  const fileTplCfg = String(pathCfg.fileTemplate || '').trim();
  // 电影：没单独填文件名模板时沿用目录模板（面板里电影只保留一个「命名模板」，文件夹与文件名同名）；
  // 剧集：目录模板只决定剧集文件夹名，单集文件名仍走默认单集模板。
  const fileTpl = fileTplCfg || (isScreenMedia ? (isTv ? DEFAULT_TV_FILE_TEMPLATE : folderTpl) : '');

  const videoBase = stripExt(isDir ? (m.sourceVideoName || '') : sourceName);
  const sourceDir = isDir ? stripExt(sourceName) : '';

  // 模板里的 / 一律压成 _（我们只建单层目录）；变量值本身的分隔符也压掉，避免标题里的
  // 「A/B」被当成两级目录（QMS 靠分层模板建多级目录，这里不做）
  const sanitize = (s) => sanitizeName(String(s || '').replace(/[\\/]+/g, '_'));
  // 多级目录：模板里允许用 / 分层（QMS 的模板也支持），逐段清洗
  const splitSegs = (s) => String(s || '').split('/').map((x) => sanitizeName(x.trim())).filter(Boolean);

  // 目录名回退：源目录名 → 视频名 → 标题
  const hasName = Boolean(vars.title || vars.code);
  const folderRender = hasName ? tidy(cleaned(renderTemplate(folderTpl, vars))) : '';
  // 只按【模板里的 /】分层；变量值里的 / 一律压成 _（标题里常有 A/B）
  const renderedSegs = (() => {
    if (!hasName) return [];
    const segsTpl = folderTpl.split('/');
    if (segsTpl.length === 1) return folderRender ? [sanitize(folderRender)] : [];
    // 先把 {actors}/{actor} 这类自带子结构的变量替换成占位符，避免被压平
    const MARK = '\u0000SUBPATH\u0000';
    const safeVars = { ...vars, actors: String(vars.actors).replace(/\//g, MARK), actor: String(vars.actor).replace(/\//g, MARK) };
    return segsTpl
      .map((seg) => tidy(cleaned(renderTemplate(seg, safeVars))))
      .flatMap((seg) => String(seg).split('/').map((x) => x.split(MARK).map((y) => sanitize(y.trim())).filter(Boolean)).flat())
      .filter(Boolean);
  })();
  const folderName = (renderedSegs.length ? renderedSegs.join('/') : '')
    || sanitize(sourceDir)
    || sanitize(videoBase)
    || sanitize(m.title || '')
    || 'unnamed';
  const folderSegs = renderedSegs.length ? renderedSegs : [folderName];

  // 文件名回退：源视频名（不含扩展名）；AV/欧美没配 fileTemplate 时与目录同名（沿用旧行为）
  const fileRender = fileTpl && hasName ? tidy(cleaned(renderTemplate(fileTpl, vars))) : '';
  const fileBase = sanitize(fileRender)
    || (fileTpl ? sanitize(videoBase) : '')
    || folderSegs[folderSegs.length - 1]
    || folderName;

  const season = Number.isFinite(Number(m.season)) && m.season != null ? Number(m.season) : 1;
  return {
    folderName,
    folderSegs,
    nameSuffix,
    fileBase: fileBase || folderName,
    seasonDir: `Season ${season}`,
    seasonNfo: 'season.nfo',
    seasonNumber: season,
  };
}

/**
 * 解析二级分类规则（每行一条，对齐 QMS 的「流派ID + 语言/国家」匹配）：
 *   动画: 16
 *   日本动画: 16 | ja
 *   国产剧: | zh
 *   其他: *
 * 语法：`名称: 流派ID,流派ID | 语言,国家`；左侧写 `*` 或两边都留空 = 默认兜底分类。
 */
export function parseCategoryRules(text) {
  return String(text || '')
    .split(/[\n\r]+/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const i = line.indexOf(':');
      if (i < 0) return null;
      const name = line.slice(0, i).trim();
      if (!name) return null;
      const rest = line.slice(i + 1).split('|');
      const left = (rest[0] || '').trim();
      const right = (rest[1] || '').trim();
      const genres = left && left !== '*'
        ? left.split(/[,，\s]+/).map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)
        : [];
      const langs = right
        ? right.split(/[,，\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean)
        : [];
      const isDefault = left === '*' || (!genres.length && !langs.length);
      return { name, genres, langs, default: isDefault };
    })
    .filter(Boolean);
}

/** 按规则挑二级分类（QMS category_movie.go / category_tvshow.go 的简化版）：
 *  流派与语言/国家都写时要求同时命中；只写一种就只看那一种；都不写 = 默认分类。 */
export function pickCategory(rules, meta = {}, kind = 'movie') {
  const list = Array.isArray(rules) ? rules : [];
  if (!list.length) return '';
  const m = meta || {};
  const gids = (m.genreIds || []).map((x) => Number(x)).filter(Boolean);
  const langs = [...(m.language ? [m.language] : []), ...(m.countries || [])]
    .map((x) => String(x).toLowerCase()).filter(Boolean);
  // 先按精确度排序：同时写了流派+语言的规则优先（更具体），再单条件，最后默认兜底。
  // 否则「动画:16」会抢在「日本动画:16|ja」前面命中，语言条件永远不生效。
  const scored = list
    .filter((r) => !r.default)
    .map((r) => ({ r, score: (r.genres.length ? 1 : 0) + (r.langs.length ? 1 : 0) }))
    .sort((a, b) => b.score - a.score);
  for (const { r } of scored) {
    const genreOk = r.genres.length ? r.genres.some((id) => gids.includes(id)) : false;
    const langOk = r.langs.length ? r.langs.some((l) => langs.includes(l)) : false;
    if (r.genres.length && r.langs.length) {
      if (genreOk && langOk) return r.name;
      continue;
    }
    if (r.genres.length && genreOk) return r.name;
    if (r.langs.length && langOk) return r.name;
  }
  const def = list.find((r) => r.default);
  return def ? def.name : '';
}

/** 集级旁挂文件名（NFO / 截图 / mediainfo），都跟着集文件基名走 */
export function episodeCompanions(fileBase) {
  return {
    nfo: `${fileBase}.nfo`,
    still: `${fileBase}.jpg`,
    mediainfo: `${fileBase}-mediainfo.json`,
  };
}
