/**
 * 刮削模块的后端：只管三件事
 *   1. 读写配置（settings.scrape_config）
 *   2. 触发 GitHub Actions 工作流
 *   3. 转发最近的运行状态
 *
 * 真正的抓取/整理/上传全在 Actions 里跑，这里不做重活。
 * 目录浏览复用现成接口（/api/115/browse、/api/drive/139/browse、/api/drive/openlist/browse）。
 */
import type { Env, UserRow } from "../infra/types";
import { json } from "../infra/util";
import { dispatchWorkflow } from "../infra/github";

/**
 * 鉴权自己实现，不从 web.ts 导入任何东西（刮削模块与主功能零耦合）。
 * 只读 users/tokens 两张表。
 */
async function userFromToken(request: Request, env: Env): Promise<UserRow | null> {
  const url = new URL(request.url);
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const token = bearer || url.searchParams.get("api_key") || request.headers.get("X-Emby-Token") || "";
  if (!token) return null;
  // 必须有 30 天过期校验：这里能触发 GitHub 工作流（有副作用），
  // 之前只查 token 存在、不查 created_at，超过 30 天的旧 token 在主面板已失效，
  // 但在刮削接口仍可用 —— 两套鉴权语义不一致（已按 infra/db.ts 的 userByToken 对齐）。
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.is_admin
       FROM tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token = ?1 AND t.created_at >= ?2`,
  ).bind(token, Math.floor(Date.now() / 1000) - 30 * 86400).first<UserRow>();
  return row || null;
}


async function requireAdmin(request: Request, env: Env): Promise<UserRow | null> {
  const u = await userFromToken(request, env);
  return u && u.is_admin === 1 ? u : null;
}

const CONFIG_KEY = "scrape_config";
const WF = "scrape.yml";
const GH_REPO = "icezxf/rust-em-cf";
const GH_BRANCH = "main";

export interface ScrapePath {
  id: string;
  kind: "movie" | "tv" | "av" | "west";
  driver: "115" | "139" | "openlist";
  name?: string;
  account?: string;          // openlist 实例名；115/139 留空表示默认账号
  source: string;
  dest: string;
  folderTemplate?: string;   // 文件夹重命名模板，如 {actor}/{code}
  fileTemplate?: string;     // 文件重命名模板
  removeWords?: string;      // 要从标题里删掉的关键词（逗号分隔）
  minSizeMb?: number;        // 最小视频体积（MB），0 = 不限
  minSize?: number;          // 同上（面板字段名，保存时归一成 minSizeMb）
  exts?: string;             // 视频扩展名，逗号分隔
  secondaryCategory?: boolean; // 二级分类
  categoryRules?: string;    // 二级分类规则（每行「名称: 流派ID | 语言/国家」）
  libraryRoot?: { driver: string; account?: string; root?: string }; // 这条路径单独指定媒体库根（空=用全局）
  secondary?: boolean;       // 同上（面板字段名）
  generateStrm?: boolean;     // 整理后直接生成 strm（免去整库同步）
  cleanupSource?: boolean;    // 整理后清理空的源目录
  downloadSubs?: boolean;     // 下载外挂字幕（默认开启；已有内嵌中文字幕时脚本会自动跳过）
  isVr?: boolean;             // VR 路径（封面兜底/裁剪策略与普通不同）
  actorSets?: boolean;        // 生成演员合集（共演 + 演员名）
  stillsMax?: number;
  stills?: number;           // 同上（面板字段名）
  enabled?: boolean;
}

export interface ScrapeConfig {
  paths: ScrapePath[];
  net?: { qps115: number; ossConcurrency: number };
  defaults?: { dryRun: boolean; concurrency: number };
  sources?: Record<string, { configured: boolean }>;
}

const EMPTY: ScrapeConfig = {
  paths: [],
  net: { qps115: 1, ossConcurrency: 3 },
  defaults: { dryRun: true, concurrency: 1 },
  sources: {},
};

async function readConfig(env: Env): Promise<ScrapeConfig> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1")
    .bind(CONFIG_KEY).first<{ value: string }>();
  if (!row?.value) return { ...EMPTY };
  try {
    const cfg = JSON.parse(row.value) as ScrapeConfig;
    return {
      ...EMPTY, ...cfg,
      paths: Array.isArray(cfg.paths) ? cfg.paths : [],
      net: { ...EMPTY.net, ...(cfg.net || {}) } as ScrapeConfig["net"],
      defaults: { ...EMPTY.defaults, ...(cfg.defaults || {}) } as ScrapeConfig["defaults"],
    };
  } catch {
    return { ...EMPTY };
  }
}

/** 密钥只回「是否已配置」，绝不回明文 */
/**
 * 管理员回完整密钥（用于回填输入框，方便直接改）；
 * 其他登录用户只回末 4 位提示，拿不到明文。
 */
function maskSources(
  input: Record<string, Record<string, unknown>> | undefined,
  withKey = false,
) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(input || {})) {
    const fields = (v || {}) as Record<string, unknown>;
    const filled = Object.entries(fields).filter(([f, val]) => f !== "configured" && f !== "enabled" && String(val ?? "").trim());
    const enabled = fields.enabled !== undefined ? String(fields.enabled) : "";
    if (!filled.length && !enabled) { out[k] = { configured: false }; continue; }
    if (withKey) {
      out[k] = { configured: true, ...(enabled ? { enabled } : {}), ...Object.fromEntries(filled.map(([f, val]) => [f, String(val)])) };
    } else {
      const sample = String(fields.key || fields.cookie || fields.server || "");
      out[k] = { configured: true, ...(enabled ? { enabled } : {}), hint: sample ? `…${sample.slice(-4)}` : "已保存" };
    }
  }
  return out;
}

/** GET /api/scrape/config */
export async function scrapeGetConfig(request: Request, env: Env): Promise<Response> {
  // 管理员才返回明文 API Key（前端输入框直接显示，方便核对/复制）
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const cfg = await readConfig(env);
  return json({
    paths: cfg.paths,
    net: cfg.net,
    defaults: cfg.defaults,
    sources: maskSources(cfg.sources as never, true),
    gh: { tokenConfigured: Boolean(env.GH_TOKEN) },
  });
}

/** POST /api/scrape/config  { patch: { paths?, net?, defaults?, sources? } } */
export async function scrapeSaveConfig(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const body = (await request.json().catch(() => ({}))) as {
    patch?: Partial<ScrapeConfig> & { sources?: Record<string, Record<string, string>> };
  };
  const cur = await readConfig(env);
  const patch = body.patch || {};

  // paths 整体替换（前端提交完整列表，避免下标错乱）
  const next: ScrapeConfig = { ...cur };
  if (Array.isArray(patch.paths)) {
    next.paths = patch.paths.map((p, i) => ({
      ...p,
      id: String(p.id || `p${i + 1}`),
      kind: (p.kind || "movie") as ScrapePath["kind"],
      driver: (p.driver || "115") as ScrapePath["driver"],
      name: p.name || "",
      account: p.account || "",
      source: String(p.source || "").trim(),
      dest: String(p.dest || "").trim(),
      folderTemplate: p.folderTemplate || "",
      fileTemplate: p.fileTemplate || "",
      removeWords: p.removeWords || "",
      minSizeMb: Number(p.minSizeMb ?? p.minSize ?? 0) || 0,
      exts: p.exts || "",
      secondaryCategory: p.secondaryCategory === true || p.secondary === true,
      categoryRules: String(p.categoryRules || ""),
      libraryRoot: p.libraryRoot && p.libraryRoot.driver ? {
        driver: String(p.libraryRoot.driver), account: String(p.libraryRoot.account || ''), root: String(p.libraryRoot.root || ''),
      } : undefined,
      generateStrm: p.generateStrm !== false,
      stillsMax: Number(p.stillsMax ?? p.stills ?? (p.kind === "movie" || p.kind === "tv" ? 0 : 20)),
      enabled: p.enabled !== false,
    })).filter((p) => p.source);
  }
  if (patch.net) next.net = { ...cur.net, ...patch.net } as ScrapeConfig["net"];
  if (patch.defaults) next.defaults = { ...cur.defaults, ...patch.defaults } as ScrapeConfig["defaults"];
  // 密钥：留空表示不改；给了新值就标记为已配置（明文存 D1，接口永不回显）
  if (patch.sources) {
    const merged = { ...(cur.sources || {}) } as Record<string, Record<string, unknown>>;
    for (const [k, v] of Object.entries(patch.sources)) {
      const obj: Record<string, string> = { ...(merged[k] as Record<string, string> || {}) };
      let any = false;
      for (const [f, val] of Object.entries(v || {})) {
        const s = String(val ?? "").trim();
        if (s) { obj[f] = s; any = true; }
      }
      if (any) merged[k] = { configured: true, ...obj };
    }
    next.sources = merged as never;
  }

  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
  ).bind(CONFIG_KEY, JSON.stringify(next)).run();
  return json({ status: "ok", saved: maskSources(next.sources as never, true) });
}

/** POST /api/scrape/trigger { kind, driver?, source?, limit?, dryRun?, force?, pathIds? } */
export async function scrapeTrigger(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  if (!env.GH_TOKEN) return json({ error: "未配置 GH_TOKEN，无法触发工作流" }, 400);
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const inputs = {
    kind: String(body.kind || "all"),
    limit: String(body.limit ?? 20),
    dry_run: body.dryRun !== false,
    force: body.force === true,
    concurrency: String(body.concurrency ?? 1),
    source: String(body.source || ""),
    path_ids: Array.isArray(body.pathIds) ? body.pathIds.join(",") : String(body.pathIds || ""),
  };
  const r = await dispatchWorkflow(env, { wf: WF, inputs, repo: GH_REPO, branch: GH_BRANCH });
  if (!r.ok) return json({ error: `触发失败 HTTP ${r.status}：${r.error || ""}` }, 502);
  return json({ status: "ok", inputs });
}

/** GET /api/scrape/runs — 最近运行（转发 GitHub API） */
export async function scrapeRuns(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  if (!env.GH_TOKEN) return json({ runs: [], note: "GH_TOKEN 未配置" });
  const url = new URL(request.url);
  const limit = Math.min(20, Math.max(1, Number(url.searchParams.get("limit") || 5)));
  const r = await fetch(
    `https://api.github.com/repos/${GH_REPO}/actions/workflows/${WF}/runs?per_page=${limit}`,
    { headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "rust-em-cf" } },
  );
  if (!r.ok) return json({ runs: [], note: `GitHub API ${r.status}` });
  const j = await r.json() as { workflow_runs?: Array<Record<string, unknown>> };
  return json({
    runs: (j.workflow_runs || []).map((w) => ({
      id: w.id, number: w.run_number, status: w.status, conclusion: w.conclusion,
      event: w.event, createdAt: w.created_at, url: w.html_url,
    })),
  });
}

/** GET /api/scrape/records?status=&q=&limit= — 刮削记录（Actions 写入，前端只读） */
export async function scrapeRecords(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const status = String(url.searchParams.get("status") || "").trim();
  const q = String(url.searchParams.get("q") || "").trim();
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));

  const where: string[] = [];
  const binds: unknown[] = [];
  if (status && status !== "all") { where.push("status = ?"); binds.push(status); }
  if (q) {
    where.push("(title LIKE ? OR src_name LIKE ? OR code LIKE ?)");
    binds.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const sql = `SELECT * FROM scrape_records ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ${limit}`;

  try {
    const rows = await env.DB.prepare(sql).bind(...binds).all();
    const counts = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM scrape_records GROUP BY status").all();
    return json({ records: rows.results || [], counts: counts.results || [] });
  } catch (e) {
    return json({ records: [], counts: [], note: `查询失败：${(e as Error).message}` });
  }
}

/**
 * GET /api/scrape/browse?driver=&account=&path=&cid=
 * 刮削自己的目录浏览（独立实现）：直接调驱动层的列目录函数，不做额外过滤。
 * 现有 /api/drive/<driver>/browse 保持原样，刮削页只用这个。
 */
export async function scrapeBrowse(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const driver = String(url.searchParams.get("driver") || "openlist").toLowerCase();
  const path = String(url.searchParams.get("path") || "/");
  const account = String(url.searchParams.get("account") || "");

  try {
    if (driver === "openlist" || driver === "alist") {
      const { listAccounts, listDir } = await import("../drives/driveopenlist");
      const accounts = await listAccounts(env);
      if (!accounts.length) return json({ error: "OpenList 未配置实例" }, 400);
      const acc = account ? (accounts.find((a) => a.name === account) || accounts[0]) : accounts[0];
      const items = await listDir(env, acc.id, path);
      return json({
        driver, account: acc.name, path,
        entries: items.map((e) => ({
          name: e.name, isDir: e.isDir,
          path: path === "/" ? "/" + e.name : path.replace(/\/+$/, "") + "/" + e.name,
        })),
      });
    }
    if (driver === "139" || driver === "mcloud") {
      const { listDir, getAuth } = await import("../drives/drive139");
      // 授权过期时 139 返回 401，listDir 会静默空列表 → 明确告诉面板去重新授权
      const auth = await getAuth(env);
      if (auth?.expires && auth.expires <= Date.now()) {
        return json({ error: "139 授权已过期，请到「网盘驱动」里刷新授权或重新扫码" }, 400);
      }
      const items = await listDir(env, path);
      return json({
        driver, path,
        entries: items.map((e) => ({
          name: e.name, isDir: e.isDir, id: e.id,
          path: path === "/" ? "/" + e.name : path.replace(/\/+$/, "") + "/" + e.name,
        })),
      });
    }
    if (driver === "115") {
      // 115 复用已有浏览函数，但把字段统一成 id/cid/path（前端下钻依赖它）
      const { webV115Browse } = await import("./web/v115");
      const r = await webV115Browse(request, env, url);
      const d = (await r.json()) as { error?: string; entries?: Array<{ name: string; fid?: string }> };
      if (d.error) return json({ error: d.error }, 400);
      const base = path === "/" ? "" : path.replace(/\/+$/, "");
      return json({
        driver, path,
        entries: (d.entries || []).map((e) => ({
          name: e.name, isDir: true, id: e.fid || "", cid: e.fid || "", fid: e.fid || "",
          path: `${base}/${e.name}`.replace(/^\/+/, "/"),
        })),
      });
    }
    return json({ error: `未知驱动: ${driver}` }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 502);
  }
}

/** POST /api/scrape/records/update — 人工修正识别结果，并可重置为待处理以便重跑 */
export async function scrapeUpdateRecord(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const id = Number(b.id) || 0;
  if (!id) return json({ error: "缺少 id" }, 400);
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [k, col] of [["title", "title"], ["year", "year"], ["code", "code"], ["kind", "kind"], ["status", "status"]] as const) {
    if (b[k] !== undefined) { sets.push(`${col} = ?`); binds.push(String(b[k])); }
  }
  if (!sets.length) return json({ error: "没有可更新的字段" }, 400);
  sets.push("updated_at = ?");
  binds.push(Math.floor(Date.now() / 1000));
  binds.push(id);
  await env.DB.prepare(`UPDATE scrape_records SET ${sets.join(", ")} WHERE id = ?`).bind(...binds).run();
  // 同步到元数据表，便于「仅整理」直接用修正后的名字
  if (b.title !== undefined || b.year !== undefined) {
    // 必须按 (driver,path_id,src_id) 精确定位：src_name 不唯一，
    // 而 scrape_records.src_name 的默认值是空串 —— 用 WHERE src_name='' 会一次改写全表空名行
    await env.DB.prepare(
      `UPDATE scrape_items
          SET title = COALESCE(?1, title), year = COALESCE(?2, year), updated_at = ?3
        WHERE driver = (SELECT driver FROM scrape_records WHERE id = ?4)
          AND path_id = (SELECT path_id FROM scrape_records WHERE id = ?4)
          AND src_id = (SELECT src_id FROM scrape_records WHERE id = ?4)`,
    ).bind(b.title ?? null, b.year ?? null, Math.floor(Date.now() / 1000), id).run().catch(() => null);
  }
  return json({ status: "ok" });
}

/** GET /api/scrape/accounts?driver= — 该驱动下已授权的账号列表 */
export async function scrapeAccounts(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const driver = String(url.searchParams.get("driver") || "115").toLowerCase();
  try {
    if (driver === "openlist" || driver === "alist") {
      const { listAccounts } = await import("../drives/driveopenlist");
      const list = await listAccounts(env);
      return json({ driver, accounts: list.map((a) => ({ name: a.name, label: `${a.name} · ${a.address}` })) });
    }
    const rows = await env.DB.prepare(
      "SELECT name FROM drive_accounts WHERE driver = ?1 ORDER BY name",
    ).bind(driver === "139" ? "139" : "115").all<{ name: string }>();
    const accounts = (rows.results || []).map((r) => ({ name: r.name, label: r.name }));
    return json({ driver, accounts });
  } catch (e) {
    return json({ driver, accounts: [], note: (e as Error).message });
  }
}
