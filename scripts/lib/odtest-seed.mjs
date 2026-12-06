/**
 * OneDrive 作为媒体库根的端到端测试夹具：
 *   node scripts/lib/odtest-seed.mjs seed     造一棵最小媒体树（strm/nfo/poster）
 *   node scripts/lib/odtest-seed.mjs lib-add  在 D1 插一条临时媒体库指向它
 *   node scripts/lib/odtest-seed.mjs clean    删临时媒体库 + OneDrive 测试树
 * 只操作 ONEDRIVE_DEST（测试里设成 _odtest），不碰真实媒体目录。
 */
import { openTree } from './tree.mjs';

const CF_ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const DB_ID = process.env.CF_D1_DATABASE_ID || '';

const SRC_DIR = '电影';
const SHOW = '寒战 (2012)';
const REL_BASE = `openlist/CF-openlist/${SRC_DIR}/${SHOW}`;
const LIB_NAME = 'OD扫描测试';

async function d1(sql) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/d1/database/${DB_ID}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json();
  if (!j.success) throw new Error(JSON.stringify(j.errors || j).slice(0, 200));
  return j.result?.[0]?.results || [];
}

const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d494844520000000100000001080200000090775' +
  '3de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082', 'hex');

async function seed() {
  const tree = openTree({ target: 'onedrive' });
  await tree.write(`${REL_BASE}/${SHOW}.strm`, 'https://example.com/odscan.m3u8\n');
  await tree.write(`${REL_BASE}/${SHOW}.nfo`,
    '<?xml version="1.0" encoding="utf-8"?>\n<movie><title>寒战</title><year>2012</year><plot>OD 扫描测试</plot><genre>动作</genre></movie>\n');
  await tree.write(`${REL_BASE}/${SHOW}-poster.png`, PNG_1x1);
  console.log(`[seed] 已写入 OneDrive：${tree.root}/${REL_BASE}/（3 个文件）`);
}

async function libAdd() {
  const now = Math.floor(Date.now() / 1000);
  const paths = JSON.stringify([`${REL_BASE}`]);
  await d1(`INSERT INTO libraries (name,type,path,created_at,local_dir,sort_order,paths) ` +
    `VALUES ('${LIB_NAME}','movies','strm/${REL_BASE}',${now},'${REL_BASE}',999,'${paths}')`);
  const rows = await d1(`SELECT id FROM libraries WHERE name='${LIB_NAME}' ORDER BY id DESC LIMIT 1`);
  console.log(`[lib-add] 临时媒体库 id=${rows[0]?.id}`);
}

async function clean() {
  try {
    const rows = await d1(`DELETE FROM libraries WHERE name='${LIB_NAME}'`);
    console.log('[clean] 临时媒体库已删', JSON.stringify(rows));
  } catch (e) { console.error('[clean] 删库失败：' + e.message); }
  try {
    const tree = openTree({ target: 'onedrive' });
    // 逐个删文件，再删空目录
    for (const f of [`${SHOW}.strm`, `${SHOW}.nfo`, `${SHOW}-poster.png`]) await tree.remove(`${REL_BASE}/${f}`);
    await tree.remove(`openlist/CF-openlist/${SRC_DIR}`).catch(() => {});
    await tree.remove('openlist/CF-openlist').catch(() => {});
    await tree.remove('openlist').catch(() => {});
    console.log('[clean] OneDrive 测试树已清');
  } catch (e) { console.error('[clean] 清 OneDrive 失败：' + e.message); }
}

const act = process.argv[2] || '';
try {
  if (act === 'seed') await seed();
  else if (act === 'lib-add') await libAdd();
  else if (act === 'clean') await clean();
  else { console.error('用法：seed | lib-add | clean'); process.exit(2); }
} catch (e) {
  console.error('失败：' + e.message);
  process.exit(1);
}
