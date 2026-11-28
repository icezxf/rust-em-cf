// 预生成缩略图：手机客户端拉海报墙时请求 ?maxWidth=400&maxHeight=600，
// 原图 200KB+ 一张，一屏 20 张就 4MB。Cloudflare 免费版没有图片缩放，
// 因此在 GitHub Actions 里用 sharp 预生成缩略图存进仓库，Worker 按参数选文件。
//
// 命名：thumbs/<sha1(仓库路径) 前 16 位>.jpg
// Worker 端用同一算法算 key，命中就返回缩略图。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.cwd();
const STRM_ROOT = path.join(ROOT, 'strm');
const COVERS_DIR = path.join(ROOT, 'covers');
const THUMBS_DIR = path.join(ROOT, 'thumbs');

// 手机海报墙常见尺寸；超过这个尺寸就不值得用缩略图
const MAX_W = 400;
const MAX_H = 600;
const QUALITY = 80;
// 原图小于这个体积就不生成缩略图（收益太小）
const MIN_SRC_BYTES = 60 * 1024;
// 生成方式变更时改这个标记，强制重建全部缩略图
const THUMB_VERSION = 'v2-fill';

export function thumbKey(repoPath) {
  return crypto.createHash('sha1').update(repoPath).digest('hex').slice(0, 16);
}

/** 只挑海报类图片：poster/folder/cover/thumb，跳过 fanart/backdrop/剧照 */
function isPosterLike(name) {
  const n = name.toLowerCase();
  if (!/\.(jpe?g|png|webp)$/.test(n)) return false;
  // 注意：不能排除 thumb —— b站/短视频类条目的封面本身就是 *-thumb.jpg，
  // 单集在没有 poster 时也用 thumb 兜底。
  if (/fanart|backdrop|logo|banner|landscape|clearlogo|disc|background/.test(n)) return false;
  return /poster|folder|cover|^[^.]*\.(jpe?g|png|webp)$/.test(n) || /poster|folder|cover/.test(n);
}

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

export async function generateThumbs() {
  let sharp;
  try { sharp = (await import('sharp')).default; }
  catch { console.log('  [thumbs] 未安装 sharp，跳过缩略图生成'); return { generated: 0, skipped: 0, failed: 0 }; }

  fs.mkdirSync(THUMBS_DIR, { recursive: true });

  // 候选：strm 下海报类图 + covers 下所有封面
  const cands = [];
  for (const f of walk(STRM_ROOT)) {
    if (isPosterLike(path.basename(f))) cands.push(f);
  }
  for (const f of walk(COVERS_DIR)) {
    if (/\.(jpe?g|png|webp)$/i.test(f) && !f.endsWith('.hash')) cands.push(f);
  }

  let generated = 0, skipped = 0, failed = 0;
  for (const src of cands) {
    const rel = path.relative(ROOT, src).split(path.sep).join('/');
    const outPath = path.join(THUMBS_DIR, thumbKey(rel + THUMB_VERSION) + '.jpg');
    try {
      const st = fs.statSync(src);
      if (st.size < MIN_SRC_BYTES) { skipped++; continue; }
      // 已生成且比源文件新就跳过（增量）
      if (fs.existsSync(outPath) && fs.statSync(outPath).mtimeMs >= st.mtimeMs) { skipped++; continue; }
      // 与 rust-em 的 resize_exact(w, h) 一致：拉伸到精确的海报比例。
      // 用 fit:'inside' 会保留 16:9 之类的原始比例，客户端按 PrimaryImageAspectRatio(0.667)
      // 去裁切就会变成"截取"，只能看到中间一块；拉伸后整张图都在框内。
      const buf = await sharp(src)
        .resize({ width: MAX_W, height: MAX_H, fit: 'fill' })
        .jpeg({ quality: QUALITY, mozjpeg: true })
        .toBuffer();
      // 缩略图没变小就不写（省仓库体积）
      if (buf.length >= st.size) { skipped++; continue; }
      fs.writeFileSync(outPath, buf);
      generated++;
    } catch { failed++; }
  }
  // 清理：删掉源图已不存在（或不再是海报类）的缩略图，避免仓库无限膨胀。
  // 候选为 0 或本次没生成任何图时跳过，防止误删全部。
  let removed = 0;
  if (cands.length > 0 && generated > 0) {
    const keep = new Set(cands.map((src) => thumbKey(path.relative(ROOT, src).split(path.sep).join('/') + THUMB_VERSION) + '.jpg'));
    let existing = [];
    try { existing = fs.readdirSync(THUMBS_DIR); } catch { existing = []; }
    for (const f of existing) {
      if (!keep.has(f)) { try { fs.unlinkSync(path.join(THUMBS_DIR, f)); removed++; } catch { /* ignore */ } }
    }
  }
  console.log(`  [thumbs] 生成 ${generated}，跳过 ${skipped}，失败 ${failed}，清理 ${removed}（候选 ${cands.length}）`);
  return { generated, skipped, failed, removed };
}

// 直接运行时执行
if (process.argv[1] && process.argv[1].endsWith('thumbs.mjs')) {
  await generateThumbs();
}
