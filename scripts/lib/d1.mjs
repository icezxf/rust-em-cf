/**
 * D1 访问的**唯一实现**（全项目共用）
 *
 * 之前 12 个脚本各自写了一份：有的 spawn `wrangler d1 execute`（每次 3~9 秒），
 * 有的自己拼 REST 请求。同一件事三四种写法，改一处容易漏。
 *
 * 这里统一走 Cloudflare REST API：
 *   POST /accounts/{acct}/d1/database/{db}/query   body { sql }
 * 优点：无子进程启动开销（实测 8.8s → 1.8s），支持一次提交多条语句，
 *      返回值按语句分组，写操作能拿到 changes。
 *
 * 环境变量：CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
 *
 * 用法：
 *   const rows = await d1Query("SELECT ...");            // 第一条语句的行
 *   const parts = await d1All("UPDATE a; SELECT ...");   // [{ rows, changes }, ...]
 *   const n = await d1Exec("DELETE ...");                // 影响行数
 *   await d1Batch(statements, { chunk: 40 });            // 大批量写入，自动切块
 *   const v = await getSetting('library_root');
 *   await setSetting('scan_logic_version', '2');
 */

const RETRY = 4;
const TIMEOUT_MS = Number(process.env.D1_TIMEOUT_MS || 60000);

function cfg() {
  const dbId = process.env.CF_D1_DATABASE_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!dbId || !token || !account) {
    throw new Error('缺少 CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  }
  return { dbId, token, account };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 底层：提交一段 SQL（可含多条语句），返回 [{ results, changes, success }] */
export async function d1All(sql) {
  const { dbId, token, account } = cfg();
  if (!String(sql || '').trim()) return [];
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${dbId}/query`;
  let lastErr = null;
  for (let attempt = 1; attempt <= RETRY; attempt += 1) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // 429/5xx 退避重试（Cloudflare 偶发限流）
      if (r.status === 429 || r.status >= 500) {
        lastErr = new Error(`D1 HTTP ${r.status}`);
        await sleep(800 * attempt);
        continue;
      }
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.success) {
        const msg = (j && j.errors && j.errors.length)
          ? j.errors.map((e) => e.message).join('; ')
          : `HTTP ${r.status}`;
        throw new Error(`D1 查询失败：${String(msg).slice(0, 200)}`);
      }
      return (j.result || []).map((one) => ({
        rows: one.results || [],
        changes: Number((one.meta && one.meta.changes) || 0),
        success: one.success !== false,
      }));
    } catch (e) {
      lastErr = e;
      // 明确的 SQL 错误不重试（重试也不会成功）
      if (/D1 查询失败/.test(String(e.message))) throw e;
      if (attempt < RETRY) await sleep(800 * attempt);
    }
  }
  throw lastErr || new Error('D1 查询失败');
}

/** 第一条语句的行 */
export async function d1Query(sql) {
  const parts = await d1All(sql);
  return (parts[0] && parts[0].rows) || [];
}

/** 执行写语句（可多条），返回受影响行数合计 */
export async function d1Exec(sql) {
  const parts = await d1All(sql);
  return parts.reduce((n, p) => n + p.changes, 0);
}

/**
 * 大批量写入：把语句数组切成若干块，每块一次请求。
 * 之前是写一个 .sql 文件再 spawn wrangler；现在直接分批提交，省掉子进程。
 */
export async function d1Batch(statements, { chunk = 40, maxBytes = 80 * 1024 } = {}) {
  const list = (statements || []).filter((s) => String(s || '').trim()).map((s) => String(s).replace(/;+\s*$/, ''));
  let done = 0;
  let totalRows = 0;
  // 按「条数 + 字节数」双重切块：只按条数(40)会在 meta_json 很大时拼出
  // 40 × 20KB = 800KB 的单条 SQL，触发 D1 的 statement too long: SQLITE_TOOBIG。
  let i = 0;
  while (i < list.length) {
    const slice = [];
    let bytes = 0;
    while (i < list.length && slice.length < chunk) {
      const n = list[i].length + (slice.length ? 2 : 0);
      if (slice.length && bytes + n > maxBytes) break;   // 下一条会超字节上限
      slice.push(list[i++]); bytes += n;
    }
    const parts = await d1All(slice.join('; '));
    // D1 多语句请求可能 HTTP 200 / 整体 success=true，但其中某条语句 success=false。
    // 以前只看 changes → 部分失败被当成全部成功（数据静默丢失，刮削/扫描都以为写进去了）。
    // 这里显式检查每条，失败就抛出块号 + 全局语句号，让调用方/CI 看得见。
    const failedAt = parts.findIndex((p) => p.success === false);
    if (failedAt >= 0) {
      throw new Error(`D1 批量写入部分失败：块 ${Math.floor(i / chunk) + 1}，第 ${i + failedAt + 1}/${list.length} 条语句（已提交块数 ${done}）`);
    }
    totalRows += parts.reduce((n, p) => n + p.changes, 0);
    done += slice.length;
    if (globalThis.process && process.stderr.isTTY && list.length > chunk) {
      process.stderr.write(`  D1 写入 ${done}/${list.length}\n`);
    }
  }
  return { statements: done, changes: totalRows };
}

/** 读 settings 里的一项（不存在返回 ''） */
export async function getSetting(key) {
  const rows = await d1Query(`SELECT value FROM settings WHERE key='${String(key).replace(/'/g, "''")}'`);
  return rows.length ? String(rows[0].value || '') : '';
}

/** 写 settings 里的一项（upsert） */
export async function setSetting(key, value) {
  const k = String(key).replace(/'/g, "''");
  const v = String(value == null ? '' : value).replace(/'/g, "''");
  return d1Exec(`INSERT INTO settings (key,value) VALUES ('${k}','${v}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
}

/** 配置是否齐全（脚本可据此决定「没配就跳过」而不是抛错） */
export function d1Ready(env = process.env) {
  return Boolean(env.CF_D1_DATABASE_ID && env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID);
}

/** SQL 字符串转义（单引号翻倍 + 截断），拼 SQL 时统一用它 */
export const q2 = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 300);
