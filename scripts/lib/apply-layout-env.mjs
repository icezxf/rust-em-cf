#!/usr/bin/env node
/**
 * 把 D1 里的「媒体库根目录」配置导出成环境变量，供 Actions 里的脚本用。
 *
 * 分工：面板/Worker 写 D1（settings.library_root），Worker 指挥 Actions；
 * Actions 每次开跑前先读一次 D1，这样连定时任务（scan 的 cron）也照面板配置跑，
 * 而不是靠 workflow_dispatch 的 inputs（定时触发没有 inputs）。
 *
 * 用法（在 workflow 里）：
 *   node scripts/lib/apply-layout-env.mjs >> "$GITHUB_ENV"
 *
 * 输出（有值才输出，没值就保持默认）：
 *   STRM_DIR        媒体库根目录（仓库内相对路径，默认 strm）
 *   ONEDRIVE_DEST   OneDrive 镜像目标目录（upload-onedrive.mjs 用）
 *   LIBRARY_TARGET  repo | onedrive
 *
 * D1 读不到（没凭据/网络抖动）时什么都不输出，脚本按默认值跑，不阻塞流程。
 */
const CF_ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const DB_ID = process.env.CF_D1_DATABASE_ID || '';

const log = (m) => console.error(`[layout] ${m}`);

async function d1(sql) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/d1/database/${DB_ID}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql }),
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json();
  if (!j.success) throw new Error(JSON.stringify(j.errors || j).slice(0, 160));
  return j.result?.[0]?.results || [];
}

(async () => {
  if (!CF_ACCOUNT || !CF_TOKEN || !DB_ID) { log('没有 CF 凭据，按默认布局跑'); return; }
  let rows;
  for (let i = 0; i < 3; i++) {
    try { rows = await d1("SELECT value FROM settings WHERE key='library_root'"); break; }
    catch (e) { log(`读 D1 失败（第 ${i + 1} 次）：${e.message}`); await new Promise((r) => setTimeout(r, 3000)); }
  }
  if (!rows || !rows.length) { log('D1 里没有 library_root，按默认布局跑'); return; }
  let cfg = {};
  try { cfg = JSON.parse(rows[0].value || '{}'); } catch { cfg = {}; }
  const strm = String(cfg.repoDir || '').replace(/^\/+|\/+$/g, '');
  const od = String(cfg.odPath || '').replace(/^\/+|\/+$/g, '');
  const out = [];
  if (strm) out.push(`STRM_DIR=${strm}`);
  if (od) out.push(`ONEDRIVE_DEST=${od}`);
  out.push(`LIBRARY_TARGET=${cfg.target === 'onedrive' ? 'onedrive' : 'repo'}`);
  process.stdout.write(out.join('\n') + '\n');
  log(`布局：STRM_DIR=${strm || '(默认 strm)'} target=${cfg.target || 'repo'} onedrive=${od || '(未设)'}`);
})();
