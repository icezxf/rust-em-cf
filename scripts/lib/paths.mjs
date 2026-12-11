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
 *   （封面已挪到媒体树 covers/，不再有仓库目录）
 *   SCRAPE_DIR    刮削中间产物（默认 meta/scrape）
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
  scrape: dir('SCRAPE_DIR', 'meta/scrape'),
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
export const scrapeAbs = (...parts) => path.join(LAYOUT.root, LAYOUT.scrape, ...parts);

