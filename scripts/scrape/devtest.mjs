#!/usr/bin/env node
/**
 * 139 测试目录自测夹具：造命名样例 → 跑刮削 → 看结果 → 清理。
 *
 *   node scripts/scrape/devtest.mjs seed      # 造样例（只写 //测试/整理前/*）
 *   node scripts/scrape/devtest.mjs status    # 打印源/目标目录现状
 *   node scripts/scrape/devtest.mjs prune     # 清老 bug 留在剧根的集级图片/mediainfo + 空季目录
 *   node scripts/scrape/devtest.mjs clean     # 删样例源文件（目标目录只打印）
 *   node scripts/scrape/devtest.mjs clean --dest   # 连测试产出的目标目录一起删
 *
 * 只动 //测试/整理前|整理后/{电影,电视剧}，其他目录一律不碰。
 * 凭据：D1 drive_accounts(driver='139')，或环境变量 V139_AUTHORIZATION。
 */
import path from 'node:path';
import { make139Driver } from './lib/drive/d139.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const argv = process.argv.slice(2);
const ACTION = argv.find((a) => !a.startsWith('--')) || 'status';
const WITH_DEST = argv.includes('--dest');
const EXTRA_EP = argv.includes('--extra');   // 只补一集，用来测「新增集是否追加、旧集与剧根是否被动」
const LEGACY = argv.includes('--legacy');   // 在目标里预造旧库形态（龙族/Season 01），验证「语义复用」

const MOVIE_SRC = '//测试/整理前/电影';
const TV_SRC = '//测试/整理前/电视剧';
const MOVIE_DEST = '//测试/整理后/电影';
const TV_DEST = '//测试/整理后/电视剧';

// 电影样例：方括号堆叠 / 全角 / 普通命名各一条
const MOVIE_FILES = [
  '[FRDS][寒战][2012][1080p][BluRay].mkv',
  '[FRDS][寒战][2012][1080p][BluRay].chs.srt',   // 外挂字幕：应随片搬走并改名
  '【字幕组】【沙丘2】【2024】【2160p】.mkv',
  '寒战2 (2016) 1080p BluRay x264.mkv',
];
// 剧集样例：一个「剧名 (年份)」目录，里面 S/E 命名、裸集号+季目录、同名复用各一条
const TV_SHOW = '龙族 (2022)';
const TV_FILES = [
  { rel: '龙族 S01E01.mkv' },              // 文件名带 S/E
  { rel: '龙族 S01E02.mkv' },              // 第二集
  { rel: 'season3/03.mkv' },               // 裸集号 + 季目录 → 测季号推断
  { rel: '龙族 (2022) S01E01.mkv' },       // 目标同名 → 测「跳过并复用」
  { rel: '龙族 S01E05.mkv' },              // 新集（追更）
  { rel: '龙族 S01E05.chs.ass' },          // 新集的外挂字幕
];
const TEST_DEST_DIRS = {
  movie: ['寒战 (2012)', '寒战2 (2016)', '沙丘2 (2024)'],
  tv: ['龙族 (2022)', '龙族'],   // '龙族' 是 --legacy 造的旧库形态目标
};

/* ---------- D1（直接打 HTTP，不依赖 wrangler） ---------- */
async function d1(sql) {
  const dbId = process.env.CF_D1_DATABASE_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!dbId || !token || !account) throw new Error('缺少 CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${dbId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json();
  if (!j.success) throw new Error('D1 查询失败: ' + JSON.stringify(j.errors || j).slice(0, 200));
  return j.result?.[0]?.results || [];
}

async function open139() {
  let auth = process.env.V139_AUTHORIZATION || '';
  if (!auth) {
    try {
      const rows = await d1("SELECT credentials FROM drive_accounts WHERE driver='139' LIMIT 1");
      if (rows.length) auth = JSON.parse(rows[0].credentials || '{}').authorization || '';
    } catch (e) { console.log('  读 D1 凭据失败：' + e.message); }
  }
  if (!auth) throw new Error('没有 139 凭据（D1 drive_accounts 或 V139_AUTHORIZATION）');
  return make139Driver({ authorization: auth, logger: { log: (m) => console.log('  ' + m) } });
}

const DUMMY = Buffer.alloc(4096, 7);   // 4KB 占位，内容不重要（只测识别/命名/移动）

async function ensureDir(drive, parentId, name) {
  const list = await drive.listDir(parentId);
  const hit = list.find((e) => e.isDir && e.name === name);
  if (hit) return hit.id;
  return await drive.mkdir(parentId, name);
}

async function putFile(drive, parentId, name) {
  const list = await drive.listDir(parentId);
  if (list.some((e) => !e.isDir && e.name === name)) { console.log(`  已存在，跳过：${name}`); return; }
  const r = await drive.upload(parentId, name, DUMMY);
  console.log(`  上传：${name}（${r.mode}）`);
}

async function seed(drive) {
  console.log('\n== 造样例：电影 ==');
  const mRoot = await drive.resolveDir(MOVIE_SRC);
  for (const name of MOVIE_FILES) await putFile(drive, mRoot, name);

  console.log('\n== 造样例：剧集 ==');
  const tRoot = await drive.resolveDir(TV_SRC);
  const showId = await ensureDir(drive, tRoot, TV_SHOW);
  const s3 = await ensureDir(drive, showId, 'season3');
  if (EXTRA_EP) {
    // 只补一条新集（模拟「追更」）
    await putFile(drive, showId, '龙族 S01E04.mkv');
  } else {
    for (const f of TV_FILES) {
      if (f.rel.startsWith('season3/')) await putFile(drive, s3, path.basename(f.rel));
      else await putFile(drive, showId, f.rel);
    }
  }
  if (LEGACY) {
    // 旧库形态：剧目录不带年份、季目录补零 —— 用来验证我们会复用而不是新建变体
    const destRoot = await drive.resolveDir(TV_DEST);
    const legacyShow = await ensureDir(drive, destRoot, '龙族');
    const legacySeason = await ensureDir(drive, legacyShow, 'Season 01');
    await putFile(drive, legacySeason, '占位.txt');
    console.log('  已造旧库形态目标：龙族/Season 01');
  }
  console.log('\n造样例完成。');
}

async function listTree(drive, rootPath, depth = 2) {
  let rootId;
  try { rootId = await drive.resolveDir(rootPath); } catch (e) { console.log(`  ${rootPath} → 打不开：${e.message}`); return; }
  console.log(`\n${rootPath}`);
  const walk = async (id, level) => {
    if (level > depth) return;
    const list = await drive.listDir(id);
    for (const e of list) {
      console.log('  ' + '  '.repeat(level - 1) + (e.isDir ? '📁 ' : '📄 ') + e.name);
      if (e.isDir && e.handle) await walk(e.handle, level + 1);
    }
  };
  await walk(rootId, 1);
}

/**
 * 清理早期 bug 的残留（只动 //测试/整理后/电视剧）：
 *   - 剧根出现「集级」文件（含 S01E02 这类标记，或 *-mediainfo.json）
 *   - 空的季目录（Season 01/ 这种）
 * 正常结构不动：tvshow.nfo / poster.jpg / fanart.jpg / clearlogo.* / seasonNN-poster.jpg
 */
async function prune(drive) {
  const rootId = await drive.resolveDir(TV_DEST);
  const shows = (await drive.listDir(rootId)).filter((e) => e.isDir && e.handle);
  for (const show of shows) {
    const inner = await drive.listDir(show.handle);
    if (!inner.some((e) => !e.isDir && /^tvshow\.nfo$/i.test(e.name))) continue;

    // 剧根本该只有 tvshow.nfo / poster.jpg / fanart.jpg / clearlogo.* / seasonNN-poster.jpg；
    // 其余「集级名」或「带剧名前缀的图/mediainfo」都是老 bug 的产物
    const showLower = String(show.name).toLowerCase();
    const junk = inner.filter((e) => {
      if (e.isDir) return false;
      const n = e.name.toLowerCase();
      if (/ - s\d{1,2}e\d{1,3}/i.test(e.name)) return true;
      if (n.startsWith(showLower) && /-(mediainfo\.json|poster\.jpg|fanart\.jpg|clearlogo\.\w+)$/.test(n)) return true;
      return false;
    });
    if (junk.length) {
      await drive.remove(junk.map((x) => x.id));
      console.log(`  ${show.name}：删除错放在剧根的 ${junk.length} 个文件（${junk.slice(0, 4).map((x) => x.name).join('、')}）`);
    }
    for (const e of inner.filter((x) => x.isDir && x.handle && /^season\s*\d+$/i.test(x.name))) {
      const kids = await drive.listDir(e.handle);
      if (!kids.length) { await drive.remove([e.id]); console.log(`  ${show.name}：删除空季目录 ${e.name}`); }
      else console.log(`  ${show.name}/${e.name}：非空（${kids.length} 项），保留`);
    }
  }
}

async function status(drive) {
  for (const p of [MOVIE_SRC, MOVIE_DEST, TV_SRC, TV_DEST]) await listTree(drive, p, 2);
}

async function clean(drive, withDest) {
  console.log('\n== 清理源目录样例 ==');
  try {
    const mRoot = await drive.resolveDir(MOVIE_SRC);
    const list = await drive.listDir(mRoot);
    const ids = list.filter((e) => MOVIE_FILES.includes(e.name)).map((e) => e.id);
    if (ids.length) { await drive.remove(ids); console.log(`  删除电影样例 ${ids.length} 个`); }
  } catch (e) { console.log('  电影清理失败：' + e.message); }

  try {
    const tRoot = await drive.resolveDir(TV_SRC);
    const list = await drive.listDir(tRoot);
    const ids = list.filter((e) => e.name === TV_SHOW).map((e) => e.id);
    if (ids.length) { await drive.remove(ids); console.log(`  删除剧集样例目录 ${TV_SHOW}`); }
    // 万一有散落文件也一起清
    const loose = list.filter((e) => !e.isDir && /^龙族.*\.mkv$/.test(e.name)).map((e) => e.id);
    if (loose.length) { await drive.remove(loose); console.log(`  删除散落样例 ${loose.length} 个`); }
  } catch (e) { console.log('  剧集清理失败：' + e.message); }

  for (const [destPath, names] of [[MOVIE_DEST, TEST_DEST_DIRS.movie], [TV_DEST, TEST_DEST_DIRS.tv]]) {
    try {
      const rootId = await drive.resolveDir(destPath);
      const list = await drive.listDir(rootId);
      const hits = list.filter((e) => e.isDir && names.includes(e.name));
      if (!hits.length) continue;
      if (withDest) { await drive.remove(hits.map((e) => e.id)); console.log(`  删除目标目录 ${hits.length} 个（${hits.map((h) => h.name).join('、')}）`); }
      else console.log(`  目标里存在测试产物（未删，加 --dest 才删）：${hits.map((h) => h.name).join('、')}`);
    } catch (e) { console.log(`  ${destPath} 清理失败：` + e.message); }
  }
}

(async () => {
  const drive = await open139();
  try {
    if (ACTION === 'seed') await seed(drive);
    else if (ACTION === 'clean') await clean(drive, WITH_DEST);
    else if (ACTION === 'status') await status(drive);
    else if (ACTION === 'prune') await prune(drive);
    else { console.log(`未知动作：${ACTION}（支持 seed / status / clean [--dest]）`); process.exit(2); }
  } finally {
    await drive.close?.();
  }
})().catch((e) => { console.error('失败：' + e.message); process.exit(1); });
