/**
 * 刮削脚本的 CLI 参数与全局常量 —— **唯一解析点**
 *
 * 之前这些常量散落在 run.mjs 里，导致 organizeOne / scrapeMovieTv 这类
 * 「本来可以独立成模块」的函数无法外移（它们读的是模块级常量）。
 * 现在统一从这里取，run.mjs 与各子模块共用同一份解析结果。
 */
import path from 'node:path';

/** 仓库根（scripts/scrape/lib → 上三级） */
export const ROOT = path.resolve(import.meta.dirname, '../../..');

const argv = process.argv.slice(2);

/** 支持 `--name value` 与 `--name=value` 两种写法 */
export function arg(name, def = '') {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3) || def;
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] || def) : def;
}

/** 只认 `--name=value`（workflow 里用的写法） */
export function argEq(name, def = '') {
  const p = `--${name}=`;
  const hit = argv.find((a) => a.startsWith(p));
  return hit ? hit.slice(p.length) : def;
}

export function flag(name) {
  return argv.includes(`--${name}`);
}

/* ---------- 运行参数 ---------- */

// 调试用：没有 scrape_config 时也能指定源目录跑（--source=/片片/完成 --limit=5）
export const SOURCE_OVERRIDE = arg('source', '');
export const DRIVER_OVERRIDE = (arg('driver', '') || '115').toLowerCase();
export const LIMIT = Number(arg('limit', '5')) || 5;
export const USEPLAN = flag('from-plan');

// all 模式会在同一进程里依次跑 movie→tv→av→west，各子模块 import 的是这个
// 活绑定；cmdKind 每轮用 setKind 更新，避免 KIND 一直是 "all" 导致
// buildNames/findTitle/parseName 误判（all 不是 isScreenMedia → 影视剧被按 AV 命名成演员名）。
export let KIND = argEq('kind', arg('kind', ''));
export function setKind(k) { KIND = k; }
export const DRY_RUN = !flag('no-dry-run');           // 默认预演（安全默认）
export const FORCE = flag('force');                   // 忽略库内缓存 / 已完成状态，强制重刮
export const CACHE_DAYS = Number(arg('cache-days', '30')) || 0;   // 元数据复用保鲜期（0=不复用）
export const MAX_ATTEMPTS = Number(arg('max-attempts', '3')) || 3; // 单条失败重试上限
export const CONCURRENCY = Number(argEq('concurrency', arg('concurrency', '1')) || 1);
export const PATH_IDS = String(argEq('path-ids', arg('path-ids', '')) || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

/* ---------- 常量表 ---------- */

/** 外挂字幕扩展名（搬运视频时一起带走） */
export const SUB_EXT = new Set(['.ass', '.srt', '.ssa', '.vtt', '.sup', '.idx', '.sub']);

/** 类型中文名 */
export const KIND_LABEL = { movie: '电影', tv: '剧集', av: '日系AV', west: '欧美' };
