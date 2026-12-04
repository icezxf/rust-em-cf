#!/usr/bin/env node
/**
 * 115 上传探针（P1 的第一件事）
 *
 * 目的：在写真正的刮削流程之前，先把「把 NFO/图片传回网盘」这一条链路跑通。
 * 这是整个「QMS 原样」方案成立的前提；它不通，就得退回「元数据外置到 meta/」的方案。
 *
 * 用法（本地或 Actions 里都能跑）：
 *   node scripts/scrape/probe-upload.mjs --dir /待整理/测试
 *   node scripts/scrape/probe-upload.mjs --dir /待整理/测试 --file ./poster.jpg
 *   node scripts/scrape/probe-upload.mjs --dir /待整理/测试 --init-only   # 只打 init 返回
 *   node scripts/scrape/probe-upload.mjs --cid 302123456                  # 直接给目录 id
 *
 * 环境变量（与 sync-115.mjs 共用同一套 Secrets）：
 *   V115_ACCESS_TOKEN / V115_REFRESH_TOKEN / V115_UID / V115_APPID
 *   V115_QPS=1（默认）
 *
 * 它会做三件事，每步都打印原始返回，方便我们对照 115 的真实字段：
 *   1. 解析目标目录（--dir 逐级列目录，或直接用 --cid）
 *   2. /open/upload/init（打印 status / bucket / object / callback）
 *      - status=2 秒传：说明 115 已有相同 sha1 的文件，直接成功
 *      - status=1 普通上传：需要 OSS，本脚本会尝试用 ali-oss 直传
 *   3. 回列目录，确认文件真的出现了
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Drive115 } from './lib/drive115.mjs';

const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] || def) : def;
};
const flag = (name) => argv.includes(`--${name}`);

const DIR = arg('dir', '');
const CID = arg('cid', '');
const FILE = arg('file', '');
const INIT_ONLY = flag('init-only');
const QPS = Number(arg('qps', process.env.V115_QPS || 1));

function head(t) {
  console.log(`\n===== ${t} =====`);
}
function dump(label, v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  console.log(`${label}: ${s && s.length > 2000 ? s.slice(0, 2000) + '…' : s}`);
}

(async () => {
  if (!process.env.V115_ACCESS_TOKEN) {
    console.error('缺少 V115_ACCESS_TOKEN（与 sync-115.mjs 用同一套 Secrets）');
    process.exit(1);
  }
  if (!DIR && !CID) {
    console.error('必填 --dir /路径 或 --cid 目录id（二选一）');
    process.exit(1);
  }

  const drive = new Drive115({
    accessToken: process.env.V115_ACCESS_TOKEN,
    refreshToken: process.env.V115_REFRESH_TOKEN || '',
    uid: process.env.V115_UID || '',
    appid: process.env.V115_APPID || '100197303',
    qps: QPS,
    verbose: true,
    stateFile: process.env.V115_STATE_FILE || path.join(os.tmpdir(), '.v115-probe-state.json'),
  });

  // ---- 1. 定位目标目录 ----
  head('1. 解析目标目录');
  const parentCid = CID || await drive.resolveDir(DIR);
  console.log(`目标目录: ${DIR || '(--cid)'} -> cid=${parentCid}`);

  const before = await drive.listDir(parentCid);
  console.log(`目录现有 ${before.length} 项`);

  // ---- 2. 准备测试文件 ----
  let filePath = FILE;
  let tmp = '';
  if (!filePath) {
    tmp = path.join(os.tmpdir(), `probe-${Date.now()}.nfo`);
    fs.writeFileSync(tmp, `<?xml version="1.0" encoding="UTF-8" ?>\n<movie>\n  <title>probe ${new Date().toISOString()}</title>\n</movie>\n`);
    filePath = tmp;
    console.log(`未指定 --file，已生成测试文件: ${filePath}（${fs.statSync(filePath).size} B）`);
  } else if (!fs.existsSync(filePath)) {
    console.error(`文件不存在: ${filePath}`);
    process.exit(1);
  } else {
    console.log(`测试文件: ${filePath}（${fs.statSync(filePath).size} B）`);
  }
  const fileName = path.basename(filePath);

  // ---- 3. 上传 ----
  head('2. 上传');
  const t0 = Date.now();
  let initData = null;
  try {
    const r = await drive.uploadInit({ filePath, parentCid });
    initData = r.data;
    dump('upload/init 原始返回', initData);
    const status = Number(initData && initData.status);
    console.log(`status=${status}  （1=需要OSS上传, 2=秒传, 6/8=签名失败）`);
    if (status === 2) {
      console.log('✅ 秒传成功（115 已有相同 sha1 的文件），file_id =', initData.file_id);
    } else if (INIT_ONLY) {
      console.log('（--init-only：到此为止，不做 OSS 上传）');
    } else if (status === 1) {
      console.log('→ 进入 OSS 上传路径（依赖 ali-oss）');
      const r2 = await drive.uploadFile({ filePath, parentCid });
      console.log('✅ OSS 上传返回:', r2);
    } else {
      console.log('⚠️ 未知 status，停止。请把上面的原始返回贴出来。');
    }
  } catch (e) {
    console.error('❌ 上传失败:', e.message);
    if (String(e.message).includes('ali-oss')) {
      console.error('   先装依赖：npm i --no-save ali-oss');
    }
    if (tmp) fs.rmSync(tmp, { force: true });
    process.exit(2);
  }
  const cost = ((Date.now() - t0) / 1000).toFixed(1);

  // ---- 4. 验证 ----
  head('3. 回列目录验证');
  const after = await drive.listDir(parentCid);
  const hit = after.find((e) => e.name === fileName);
  console.log(`目录现有 ${after.length} 项；${hit ? '✅ 找到了 ' + fileName + `（fid=${hit.fid}）` : '❌ 没找到 ' + fileName}`);

  head('汇总');
  console.log(JSON.stringify({
    parentCid, fileName,
    bytes: fs.statSync(filePath).size,
    initStatus: initData && initData.status,
    uploaded: !!hit,
    fileId: hit ? hit.fid : (initData && initData.file_id) || '',
    seconds: Number(cost),
    apiCalls: drive.calls,
  }, null, 2));
  if (tmp) fs.rmSync(tmp, { force: true });
  console.log('\n注意：探针只负责「能传上去」。真正的刮削流程还要做 move/rename/NFO 命名与台账。');
})().catch((e) => {
  console.error('探针异常:', e);
  process.exit(1);
});
