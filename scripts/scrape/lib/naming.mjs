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
  // QMS：1-2 位用「, 」连接，3 位及以上写「多人演员」
  const actorText = names.length >= 3 ? '多人演员' : names.join(', ');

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
    actors: actorText,
    actor: actorText,
    tmdb_id: m.tmdbId ? `{tmdbid-${m.tmdbId}}` : '',
    resolution: m.resolution || '',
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
 * 渲染：`{var}` 替换，取不到的变量原样保留（QMS 行为）。
 * 同时兼容 QMS 新语法的写法 `{{ var }}` / `{{var}}`（只做变量替换，不支持 {% if %} 等控制结构）。
 */
export function renderTemplate(tpl, vars) {
  const has = (k) => Object.prototype.hasOwnProperty.call(vars, k);
  return String(tpl || '')
    .replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (whole, key) => (has(key) ? String(vars[key]) : whole))
    .replace(/\{([a-z_]+)\}/g, (whole, key) => (has(key) ? String(vars[key]) : whole));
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
export function buildNames({ kind = 'movie', meta = {}, pathCfg = {}, sourceName = '', isDir = false } = {}) {
  const isTv = kind === 'tv';
  const isScreenMedia = isTv || kind === 'movie';
  const m = meta || {};
  const vars = templateVars(m, kind);

  // removeWords：先把配置里的噪声词按空格切掉（沿用旧行为）
  const cleaned = (v) => {
    let s = String(v || '');
    for (const w of String(pathCfg.removeWords || '').split(/[,，]+/).map((x) => x.trim()).filter(Boolean)) {
      if (w) s = s.split(w).join(' ');
    }
    return s;
  };

  const folderTpl = String(pathCfg.folderTemplate || pathCfg.naming || '').trim()
    || (isScreenMedia ? DEFAULT_FOLDER_TEMPLATE : '{code}');
  const fileTplCfg = String(pathCfg.fileTemplate || '').trim();
  const fileTpl = fileTplCfg || (isScreenMedia ? (isTv ? DEFAULT_TV_FILE_TEMPLATE : DEFAULT_MOVIE_FILE_TEMPLATE) : '');

  const videoBase = stripExt(isDir ? (m.sourceVideoName || '') : sourceName);
  const sourceDir = isDir ? stripExt(sourceName) : '';

  // 模板里的 / 一律压成 _（我们只建单层目录）；变量值本身的分隔符也压掉，避免标题里的
  // 「A/B」被当成两级目录（QMS 靠分层模板建多级目录，这里不做）
  const sanitize = (s) => sanitizeName(String(s || '').replace(/[\\/]+/g, '_'));

  // 目录名回退：源目录名 → 视频名 → 标题
  const hasName = Boolean(vars.title || vars.code);
  const folderRender = hasName ? tidy(cleaned(renderTemplate(folderTpl, vars))) : '';
  const folderName = sanitize(folderRender)
    || sanitize(sourceDir)
    || sanitize(videoBase)
    || sanitize(m.title || '')
    || 'unnamed';

  // 文件名回退：源视频名（不含扩展名）；AV/欧美没配 fileTemplate 时与目录同名（沿用旧行为）
  const fileRender = fileTpl && hasName ? tidy(cleaned(renderTemplate(fileTpl, vars))) : '';
  const fileBase = sanitize(fileRender)
    || (fileTpl ? sanitize(videoBase) : '')
    || folderName;

  const season = Number.isFinite(Number(m.season)) && m.season != null ? Number(m.season) : 1;
  return {
    folderName,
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

/**
 * 按规则挑二级分类（QMS category_movie.go / category_tvshow.go 的简化版）：
 * 流派与语言/国家都写时要求同时命中；只写一种就只看那一种；都不写 = 默认分类。
 */
export function pickCategory(rules, meta = {}, kind = 'movie') {
  const list = Array.isArray(rules) ? rules : [];
  if (!list.length) return '';
  const m = meta || {};
  const gids = (m.genreIds || []).map((x) => Number(x)).filter(Boolean);
  const langs = [...(m.language ? [m.language] : []), ...(m.countries || [])]
    .map((x) => String(x).toLowerCase()).filter(Boolean);
  for (const r of list) {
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
