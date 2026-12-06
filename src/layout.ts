/**
 * 仓库目录布局的唯一来源（Worker 侧），与 scripts/lib/paths.mjs 保持同一套默认值。
 *
 * 注意事项：
 *  - 这里都是**仓库内相对路径**（Worker 只拼 GitHub raw URL / D1 值，不碰文件系统）
 *  - `items.strm_path`、`libraries.path` 这些 D1 值里已经带着 `<strm>/` 前缀，
 *    改布局时除了改这里，还要把库里存量值一起迁移（见 HANDOFF「换目录」小节）
 */
export const STRM_DIR = 'strm';
export const COVERS_DIR = 'meta/covers';
export const THUMBS_DIR = 'meta/thumbs';

/** `strm/...`；rel 为空时就是媒体根 */
export const strmPath = (rel = '') => {
  const r = String(rel).replace(/^\/+|\/+$/g, '');
  return r ? `${STRM_DIR}/${r}` : STRM_DIR;
};

export const coversPath = (name: string) => `${COVERS_DIR}/${name}`;
export const thumbsPath = (name: string) => `${THUMBS_DIR}/${name}`;

/** 是否在媒体根下 */
export const isStrmPath = (p: string) => p === STRM_DIR || p.startsWith(`${STRM_DIR}/`);

/** 去掉 `<strm>/` 前缀，得到媒体根内的相对路径 */
export const stripStrm = (p: string) =>
  p === STRM_DIR ? '' : p.startsWith(`${STRM_DIR}/`) ? p.slice(STRM_DIR.length + 1) : p;
