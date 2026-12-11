/**
 * 仓库目录布局的唯一来源（Node 脚本侧）。
 *
 * 以前每个脚本各自写 `path.join(ROOT, 'strm')` / `'meta/covers'` / `'meta/thumbs'`，
 * 还各自拼 `strm/` 前缀写进 D1，换目录要改十几处、还要重建库里的 strm_path。
 * 现在统一从这里取；要换布局只改这里（或设环境变量），Worker 侧对应 src/layout.ts。
 *
 * 环境变量（都可选，默认值=现有布局）：
 *   REPO_ROOT     仓库根（默认 脚本上两级）
 *   STRM_DIR      媒体库根目录（默认 strm）—— D1 里 strm_path 的前缀也来自这里
 *   META_DIR      元数据根（默认 meta）
 *   COVERS_DIR    封面目录（默认 meta/covers，Worker 按 <key>.jpg 取）
 *   THUMBS_DIR    缩略图目录（默认 meta/thumbs）
 *   SCRAPE_DIR    刮削中间产物（默认 meta/scrape）
 *   ACTORS_DIR    演员头像缓存（默认 meta/actors）
 */
import path from 'node:path';

const trimSlashes = (s) => String(s || '').replace(/^\/+|\/+$/g, '');

const ROOT = process.env.REPO_ROOT
  ? path.resolve(process.env.REPO_ROOT)
  : path.resolve(import.meta.dirname, '../..');

const dir = (envKey, def) => trimSlashes(process.env[envKey] || def);

export const LAYOUT = Object.freeze({
  root: ROOT,
  strm: dir('STRM_DIR', 'strm'),
  meta: dir('META_DIR', 'meta'),
  covers: dir('COVERS_DIR', 'meta/covers'),
  thumbs: dir('THUMBS_DIR', 'meta/thumbs'),
  scrape: dir('SCRAPE_DIR', 'meta/scrape'),
  actors: dir('ACTORS_DIR', 'meta/actors'),
});

/** D1 / Worker 里 `strm_path`、`libraries.path` 的前缀（带结尾斜杠），例如 `strm/` */
export const strmPrefix = `${LAYOUT.strm}/`;

/** 仓库内相对路径（正斜杠），给 D1 用 */
/**
 * 媒体树里的相对路径：`<驱动>/<账号>/<相对路径>`（空段自动省略）。
 * 之前有 8 处各自手拼 `[driver, account, rel].filter(Boolean).join('/')`，
 * 少一个 filter 就会拼出 `115//x` 这种路径，统一到这里。
 */
export function mediaPath(...parts) {
  return parts
    .filter((x) => x !== null && x !== undefined && String(x).trim() !== '')
    .map((x) => String(x).replace(/^\/+|\/+$/g, ''))
    .join('/');
}

export const repoRel = (absPath) => path.relative(LAYOUT.root, absPath).split(path.sep).join('/');

export const strmAbs = (...parts) => path.join(LAYOUT.root, LAYOUT.strm, ...parts);
export const metaAbs = (...parts) => path.join(LAYOUT.root, LAYOUT.meta, ...parts);
export const coversAbs = (...parts) => path.join(LAYOUT.root, LAYOUT.covers, ...parts);
export const thumbsAbs = (...parts) => path.join(LAYOUT.root, LAYOUT.thumbs, ...parts);
export const scrapeAbs = (...parts) => path.join(LAYOUT.root, LAYOUT.scrape, ...parts);
export const actorsAbs = (...parts) => path.join(LAYOUT.root, LAYOUT.actors, ...parts);

