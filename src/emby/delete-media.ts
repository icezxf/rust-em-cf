/**
 * Emby 删除条目 —— 联动删除「网盘源文件 + 媒体根镜像 + D1 索引」。
 *
 * 设计原则（对齐 QMS 的联动删除）：
 *   - 只 admin 可删
 *   - 一次判断删除范围（scope），网盘和镜像用同一个 scope，两边天然一致
 *   - 先删网盘、再删镜像、最后删 D1；任一步失败则保留 D1（可重试，不产生孤儿）
 *   - 电影/AV：整目录删——网盘侧直接删「视频所在文件夹」（含所有侧车/分片），
 *     镜像侧 Graph DELETE 整个目录，D1 清同目录全部条目。不逐个文件匹配。
 *   - 剧集 Episode：只删该集文件；Season/Series：独立目录整删
 *
 * 一期实现：网盘 139（回收站）+ 115（DO 串行 1 QPS）+ openlist/AList（/api/fs/remove）
 *          + 媒体根镜像（OneDrive Graph DELETE，进回收站）。
 * 三个驱动的删除编排统一（scope 判定→收集映射→删网盘→删镜像→清 D1），仅网盘 API 实现不同。
 *
 * 本文件是独立模块，只被 src/emby/items.ts 的薄 handler 调用。
 */
import type { Env } from "../infra/types";
import { json } from "../infra/util";

type DeleteScope = "dir" | "file";

type ItemRow = {
  id: number; title: string; type: string; library_id: number;
  strm_path: string; strm_content: string; poster: string; fanart: string;
  stills: string; series_id: number | null; season_number: number | null; parent_id: number | null;
};

/** 从 strm_content 的 URL 解析网盘映射；解析不出返回 null（该项无法联动删网盘，但镜像/D1 仍处理）。
 *  openlist 的 strm_content 是本项目域名的 /d/<编码路径>，driver="openlist"，path 为网盘绝对路径。 */
function parseRemote(content: string): {
  driver: "139" | "115" | "openlist" | "";
  fileId: string; pickcode: string; acct: string; path: string; url: string;
} {
  const empty = { driver: "" as const, fileId: "", pickcode: "", acct: "", path: "", url: "" };
  try {
    const u = new URL(content);
    const fileId = u.searchParams.get("fileId") || "";
    const pickcode = u.searchParams.get("pickcode") || "";
    const acct = u.searchParams.get("acct") || "";
    const path = decodeURIComponent(u.searchParams.get("path") || "");
    if (fileId) return { driver: "139", fileId, pickcode: "", acct, path, url: content };
    if (pickcode) return { driver: "115", fileId: "", pickcode, acct, path, url: content };
    if (/^\/d\//.test(u.pathname)) {
      const realPath = decodeURIComponent(u.pathname.replace(/^\/d\/?/, ""));
      if (realPath) return { driver: "openlist", fileId: "", pickcode: "", acct, path: "/" + realPath, url: content };
    }
  } catch { /* ignore */ }
  return empty;
}

/** D1 strm_path（strm/[onedrive/]<root>/...）→ Graph 相对 library_root.root 的路径。
 *  <root> 来自面板配置；去掉 strm/ 与可选的 onedrive/ 与 root 段，得到 Graph 内相对路径。 */
function toGraphRel(strmPath: string, root: string): string {
  let s = String(strmPath || "").replace(/^\/+/, "").replace(/^strm\//, "");
  s = s.replace(/^onedrive\//, "");           // 镜像统一落在 OneDrive 树
  const r = String(root || "").replace(/^\/+|\/+$/g, "");
  if (r && s.startsWith(r + "/")) s = s.slice(r.length + 1);
  return s;
}

async function deleteMediaInner(
  env: Env,
  user: { id: number; is_admin: number },
  itemId: string,
): Promise<Response> {
  if (user.is_admin !== 1) return json({ error: "Forbidden" }, 403);
  const id = Number(itemId);
  if (!Number.isFinite(id)) return json({ error: "invalid id" }, 404);

  const row = await env.DB.prepare(
    "SELECT id,title,type,library_id,strm_path,strm_content,poster,fanart,stills,series_id,season_number,parent_id FROM items WHERE id=?1",
  ).bind(id).first<ItemRow>();
  if (!row) return json({ error: "not found" }, 404);

  const rootRow = await env.DB.prepare("SELECT value FROM settings WHERE key='library_root'").first<{ value: string }>();
  // 媒体根完全跟随面板配置（library_root.root），不写死。
  // 删除是高危操作：配置缺失时宁可拒绝删除，也不用默认根去误删网盘文件。
  let odRoot = "";
  try { const o = JSON.parse(rootRow?.value || "{}"); if (o.root) odRoot = String(o.root); } catch { /* ignore */ }
  if (!odRoot) return json({ error: "媒体库根未配置（设置 → 媒体根），拒绝删除以免误删" }, 400);

  const remote = parseRemote(row.strm_content || "");
  const type = String(row.type || "");
  const errors: string[] = [];
  const warnings: string[] = [];

  // ---- Scope 与删除目录推导（Series/Season 的 strm_path 是虚拟路径，要从子 Episode 取真实目录）----
  let deleteDir = "";   // 要整删的目录（Graph 相对 root），scope=dir 时有效
  let d1DirPrefix = ""; // 当前 item 在 D1 的 strm_path 目录前缀（到 /），函数级供后面 D1 级联用
  let scope: DeleteScope = "file";
  let relNoRoot = "";   // 当前 item 自身文件（scope=file 时有效）
  let virtualEpisodePaths: string[] = []; // 虚拟项(Series/Season)的子集 strm_path，逐集删镜像时用

  if (type === "Series" || type === "Season") {
    // 虚拟路径：series:<root>/... 或 season:<root>/...:3 —— 不能直接当文件路径删。
    // 优先从该系列/季下的 Episode 的真实 strm_path 反推目录。
    const childRows = type === "Series"
      ? (await env.DB.prepare("SELECT strm_path FROM items WHERE series_id=?1 AND type='Episode'").bind(id).all<{ strm_path: string }>()).results || []
      : (await env.DB.prepare("SELECT strm_path FROM items WHERE parent_id=?1 AND type='Episode'").bind(id).all<{ strm_path: string }>()).results || [];
    virtualEpisodePaths = childRows.map((c) => c.strm_path).filter(Boolean);
    const child = childRows[0];
    if (child?.strm_path) {
      const rel = toGraphRel(child.strm_path, odRoot);
      // Series: 剧根目录 = 去掉 /Season N/xxx；Season: 季目录 = 去掉 /xxx
      deleteDir = type === "Series" ? rel.replace(/\/Season\s*\d+\/[^/]+$/i, "") : rel.replace(/\/[^/]+$/, "");
      if (type === "Season") {
        // 对齐 QMS ExtractSeasonsFromSeasonPath：只有「独立季目录」才整目录删；
        // 非独立（集文件混在剧根下）则逐集删，避免误删其它季。
        // 判定：目录名首字符是 s/S，且含 "season N" 或以 s\d+ 结尾（如 Season 3 / S03）。
        const dirName = deleteDir.split("/").pop() || "";
        const isStandaloneSeason = /^\s*s/i.test(dirName)
          && (/season\s+0*\d+/i.test(dirName) || /s\d+\s*$/i.test(dirName));
        if (!isStandaloneSeason) scope = "file"; // 逐集删
      }
    } else {
      // 子 Episode 已被删空（如先删了季、再删整剧）→ 从自身虚拟路径推导，
      // 否则 deleteDir 为空 → 镜像删除报「无法确定目录」→ 客户端 500。
      // series:<root>/<drive>/.../<剧名>  → <root>/<drive>/.../<剧名>
      // season:<root>/<drive>/.../<剧名>:3 → <root>/<drive>/.../<剧名>/Season 3
      let v = String(row.strm_path || "").replace(/^(series|season):/, "");
      if (type === "Season") {
        const m = v.match(/^(.*):(\d+)$/);
        if (m) v = `${m[1]}/Season ${m[2]}`;
      }
      // 去掉 library_root 前缀（虚拟路径是 <root>/...，不是 strm/onedrive/<root>/...）
      const r = String(odRoot || "").replace(/^\/+|\/+$/g, "");
      if (r && v.startsWith(r + "/")) v = v.slice(r.length + 1);
      deleteDir = v;
      warnings.push(`剧/季无子项，按自身虚拟路径删: ${deleteDir.slice(-50)}`);
    }
    scope = "dir";
  } else {
    relNoRoot = toGraphRel(row.strm_path, odRoot);
    const dirRel = relNoRoot.replace(/\/[^/]+$/, "");
    // D1 里当前 item 所在目录的 strm_path 前缀（到最后一个 /），用于 substr 精确匹配同目录条目。
    d1DirPrefix = String(row.strm_path || "").replace(/\/[^/]+$/, "") + "/";
    if (type === "Movie" || type === "Video") {
      // 电影/AV：一律整目录删（对齐 QMS 电影只删父文件夹的做法）。
      // 不再按 D1 同目录 item 数判断——那会把一个目录下的多个视频拆成
      // 「逐个文件 + basename 侧车」的脆弱匹配，侧车命名不规整就漏删。
      // 这里直接把「视频所在文件夹」作为删除范围，网盘/镜像/D1 三处统一。
      scope = "dir";
      deleteDir = dirRel;
    }
    // Episode 保持 file（只删该集）
  }

  // ---- ① 网盘源文件删除 ----
  // 139：收集 fileId + path，列目录补齐同名 sidecar 后一次 batchTrash；
  // 115：收集 path 逐个经 DO 串行删除（QPS=1）。
  // openlist：收集 /d/ 播放 URL，交给 driveopenlist.removeByUrl 删文件/目录。
  let fileIdsToDelete: string[] = [];
  let files139: { fileId: string; path: string }[] = [];
  // 115：file 级删单文件（Episode），dir 级删整目录（电影/剧/季）。
  // path 用网盘相对路径（来自 strm_content，不含 115/1616 前缀）；dir=true 时 path 是文件夹路径。
  let paths115: { path: string; acct: string; dir: boolean }[] = [];
  // openlist：{url, isDir}；dir=电影/剧/季删整文件夹，file=Episode 删单文件。
  let urlsOpenList: { url: string; isDir: boolean }[] = [];
  let deleteAcct = remote.acct || "default";

  const collectRemote = (content: string) => {
    const p = parseRemote(content || "");
    if (p.driver === "139" && p.fileId) {
      fileIdsToDelete.push(p.fileId);
      files139.push({ fileId: p.fileId, path: p.path });
      if (p.acct) deleteAcct = p.acct;
    } else if (p.driver === "115" && p.path) {
      // dir 级：取视频所在文件夹（去掉最后一段文件名）。
      // Series：再往上一级到「剧根目录」（对齐 QMS DeleteNetdiskTvshowByItemId，
      //         它删 tvshow 根而不是单个季目录；季目录在 Season 删除时才单独删）。
      // Movie/Season：删视频所在文件夹本身。
      // Episode(file 级)：保留完整文件路径。
      let folderPath = scope === "dir" ? p.path.replace(/\/[^/]+$/, "") : p.path;
      if (scope === "dir" && type === "Series") folderPath = folderPath.replace(/\/[^/]+$/, "");
      if (!folderPath) folderPath = "/"; // 极端：文件在根，不能删「/」，DO 会拒绝空路径
      paths115.push({ path: folderPath, acct: p.acct || "default", dir: scope === "dir" });
    } else if (p.driver === "openlist" && p.url) {
      // removeByUrl 内部从 /d/<path> 解析真实路径；dir 级删文件夹，file 级删单文件。
      urlsOpenList.push({ url: p.url, isDir: scope === "dir" });
    }
  };

  if (remote.driver) {
    collectRemote(row.strm_content || "");
  }
  if (type === "Series" || type === "Season" || scope === "dir") {
    // 剧/季 或 独占目录：查相关 items 的 strm_content，收集全部网盘文件
    let related: { strm_content: string }[] = [];
    if (type === "Series") {
      related = (await env.DB.prepare("SELECT strm_content FROM items WHERE series_id=?1 AND type='Episode'").bind(id).all<{ strm_content: string }>()).results || [];
    } else if (type === "Season") {
      related = (await env.DB.prepare("SELECT strm_content FROM items WHERE parent_id=?1 AND type='Episode'").bind(id).all<{ strm_content: string }>()).results || [];
    } else if (deleteDir) {
      related = (await env.DB.prepare("SELECT strm_content FROM items WHERE substr(strm_path,1,length(?1))=?1").bind(d1DirPrefix).all<{ strm_content: string }>()).results || [];
    }
    for (const r of related) collectRemote(r.strm_content || "");
  }
  fileIdsToDelete = [...new Set(fileIdsToDelete)].filter(Boolean);
  // 115 同路径去重（dir 与 file 同路径也不能合并：删法不同）
  const seen115 = new Set<string>();
  paths115 = paths115.filter((x) => {
    const k = `${x.acct}|${x.dir ? "d" : "f"}|${x.path}`;
    if (seen115.has(k)) return false;
    seen115.add(k);
    return true;
  });
  // openlist 去重（同一 URL 可能来自主 item 和 related 子集）
  const seenOL = new Set<string>();
  urlsOpenList = urlsOpenList.filter((x) => {
    const k = `${x.isDir ? "d" : "f"}|${x.url}`;
    if (seenOL.has(k)) return false;
    seenOL.add(k);
    return true;
  });

  if (fileIdsToDelete.length) {
    try {
      const { proxyApi, listDir } = await import("../drives/drive139");
      // 139 网盘：电影/剧/季整目录删时，直接把「目录 fileId」交给 batchTrash
      //（139 的批量回收站接受目录 id，整棵删，侧车/分片不漏）。
      // 只有单文件删（Episode）才按 basename 前缀补齐 sidecar。
      if (scope === "dir" && files139.length) {
        // 用子视频的原生网盘路径反推要删的文件夹（strm_content.path 不含 Graph 的 139/1616 前缀）。
        // 电影→一个文件夹；Season→季目录；Series→可能跨多个季目录，逐个都删。
        const byFolder = new Map<string, string[]>(); // folderPath -> 该目录下的视频 fileId（找不到目录时回退）
        for (const f of files139) {
          if (!f.path) continue;
          const fileSlash = f.path.lastIndexOf("/");
          const folderPath = fileSlash >= 0 ? f.path.slice(0, fileSlash) : "";
          const ids = byFolder.get(folderPath) || [];
          if (f.fileId) ids.push(f.fileId);
          byFolder.set(folderPath, ids);
        }
        const folderIds: string[] = [];
        const fallbackIds: string[] = [];
        const missing: string[] = [];
        for (const [folderPath, ids] of byFolder) {
          const parentSlash = folderPath.lastIndexOf("/");
          const folderName = parentSlash >= 0 ? folderPath.slice(parentSlash + 1) : folderPath;
          const parentPath = "/" + (parentSlash >= 0 ? folderPath.slice(0, parentSlash) : "");
          const entries = await listDir(env, parentPath, deleteAcct).catch(() => [] as { name: string; isDir: boolean; id: string }[]);
          const folder = entries.find((e) => e.isDir && e.name === folderName);
          if (folder?.id) folderIds.push(folder.id); // 目录 id 一把删，含里面所有文件/侧车/分片
          else { fallbackIds.push(...ids); missing.push(folderName); } // 目录找不到→回退按文件删（幂等）
        }
        fileIdsToDelete = [...new Set([...folderIds, ...fallbackIds])].filter(Boolean);
        if (missing.length) warnings.push(`139 目录未找到，回退按文件删: ${missing.map((s) => s.slice(-30)).join(",").slice(0, 60)}`);
      } else if (scope === "file") {
        // 单文件：列父目录补齐同名 sidecar（nfo/图/mediainfo）一起删。
        for (const f of files139) {
          if (!f.path) continue;
          const slash = f.path.lastIndexOf("/");
          if (slash < 0) continue;
          const parentPath = "/" + f.path.slice(0, slash);
          const fileName = f.path.slice(slash + 1);
          const baseName = fileName.replace(/\.[^.]+$/, "");
          const entries = await listDir(env, parentPath, deleteAcct).catch(() => []);
          for (const e of entries) {
            if (e.isDir) continue;
            if (e.name === fileName || e.name.startsWith(baseName + ".") || e.name.startsWith(baseName + "-")) {
              if (e.id) fileIdsToDelete.push(e.id);
            }
          }
        }
      }
      fileIdsToDelete = [...new Set(fileIdsToDelete)].filter(Boolean);
      const r = await proxyApi(env, "/recyclebin/batchTrash", { fileIds: fileIdsToDelete }, deleteAcct);
      const rd = r.data as { code?: string; desc?: string; message?: string; taskId?: string; taskInfo?: { taskId?: string; status?: string } } | undefined;
      // 关键：proxyApi 的 ok 只表示 HTTP 通，139 业务失败藏在 body.code 里（成功是 "0000"）。
      // 旧代码只看 ok → 业务失败也当成功 → 返回 204 但网盘没删、D1 已删（孤儿）。
      const bizCode = rd ? String(rd.code ?? "") : "";
      const bizFail = bizCode && bizCode !== "0000" && bizCode !== "0";
      if (!r.ok || bizFail) {
        errors.push(`139 删除失败: ${r.error || `${bizCode} ${rd?.desc || rd?.message || "unknown"}`}`);
      } else {
        // 139 batchTrash 是异步任务：不等待可能任务未落定就被判成功。
        const taskId = String(rd?.taskId || rd?.taskInfo?.taskId || "");
        if (taskId) await wait139Task(env, deleteAcct, taskId);
        // 网盘侧父空目录清理：电影/剧/季整目录删后，其父目录链上可能留下空壳。
        // best-effort，逐层校验「真空」才删，最多 3 层，只清深度>=3 的目录。
        if (scope === "dir") {
          try {
            const firstPath = files139.find((f) => f.path)?.path || "";
            const fileSlash = firstPath.lastIndexOf("/");
            const folderPath = fileSlash >= 0 ? firstPath.slice(0, fileSlash) : "";
            await cleanup139EmptyParents(env, deleteAcct, folderPath);
          } catch { /* best-effort */ }
        }
      }
    } catch (e) { errors.push(`139 删除异常: ${e instanceof Error ? e.message : String(e)}`); }
  }

  // 115：逐个经 FETCHER DO（1 QPS 令牌桶串行）删除网盘源文件
  if (paths115.length) {
    try {
      const { loadToken } = await import("../drives/v115");
      for (const item of paths115) {
        const token = await loadToken(env, item.acct === "default" ? "default" : item.acct);
        if (!token) { errors.push(`115 未授权（账号 ${item.acct}）`); continue; }
        const id = env.FETCHER.idFromName("apac-fetch");
        const stub = env.FETCHER.get(id, { locationHint: "apac" });
        const resp = await stub.fetch("https://do.local/fetch", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CI-Token": String((env as unknown as Record<string, unknown>).CI_REFRESH_TOKEN || "") },
          body: JSON.stringify({ op: "v115-delete", token: token.access_token, path: item.path, dir: item.dir, account: item.acct }),
        });
        let out: { ok?: boolean; error?: string } = {};
        try { out = await resp.json() as typeof out; } catch { /* ignore */ }
        if (!out.ok) errors.push(`115 删除失败 ${item.path.slice(-40)}: ${out.error || `HTTP ${resp.status}`}`);
      }
    } catch (e) { errors.push(`115 删除异常: ${e instanceof Error ? e.message : String(e)}`); }
  }

  // openlist：逐个调 driveopenlist.removeByUrl（AList /api/fs/remove），dir 删整目录、file 删单文件。
  if (urlsOpenList.length) {
    try {
      const { removeByUrl, listDir: olListDir, firstAccount } = await import("../drives/driveopenlist");
      const acc = await firstAccount(env);
      for (const item of urlsOpenList) {
        let extraNames: string[] = [];
        if (!item.isDir) {
          // 单文件删：列父目录补齐同名侧车（nfo/图/字幕/mediainfo），对齐 139/115 的做法。
          try {
            const u = new URL(item.url);
            const realPath = decodeURIComponent(u.pathname.replace(/^\/d\/?/, ""));
            const slash = realPath.lastIndexOf("/");
            const parent = "/" + realPath.slice(0, slash);
            const fileName = realPath.slice(slash + 1);
            const baseName = fileName.replace(/\.[^.]+$/, "");
            const entries = acc ? await olListDir(env, acc.id, parent) : [];
            extraNames = entries
              .filter((e) => !e.isDir && (e.name === fileName || e.name.startsWith(baseName + ".") || e.name.startsWith(baseName + "-")))
              .map((e) => e.name);
          } catch { /* 列失败则只删主文件 */ }
        }
        const r = await removeByUrl(env, item.url, item.isDir, extraNames);
        if (!r.ok) errors.push(`openlist 删除失败 ${item.url.slice(-40)}: ${r.error || "unknown"}`);
      }
    } catch (e) { errors.push(`openlist 删除异常: ${e instanceof Error ? e.message : String(e)}`); }
  }

  if (!fileIdsToDelete.length && !paths115.length && !urlsOpenList.length) {
    warnings.push("网盘源文件未删除（未识别驱动），仅清除了镜像和索引");
  }

  // ---- ② 媒体根镜像删除（OneDrive Graph）----
  try {
    const { graphDelete, graphListAll } = await import("../infra/graph");
    if (scope === "dir") {
      if (!deleteDir) {
        errors.push("无法确定要删除的目录（无子集），已跳过镜像删除");
      } else {
        // 整目录删：先确认存在，再删（避免 404 被当成功掩盖路径错误）
        const parent = deleteDir.replace(/\/[^/]+$/, "");
        const name = deleteDir.split("/").pop() || "";
        const exists = (await graphListAll(env, odRoot, parent)).some((e) => e.dir && e.name === name);
        if (!exists) {
          // 目录不存在也算删成功（幂等），但记录 warning 便于发现路径问题
          warnings.push(`镜像目录不存在（可能已删）: ${deleteDir.slice(-50)}`);
        } else {
          const r = await graphDelete(env, odRoot, deleteDir);
          if (!r.ok) errors.push(`镜像目录删除失败 ${deleteDir.slice(-40)}: ${r.error || ""}`);
        }
      }
    } else {
      // 单文件删：不依赖 D1 的 poster/fanart/stills 字段（它们可能是远程 URL），
      // 改为列镜像目录，按 strm basename 前缀删所有 sidecar（nfo/图/字幕/mediainfo/oshash）。
      // 虚拟项(Series/Season)非独立目录逐集删时 relNoRoot 为空，改从子集 strm_path 逐个删。
      const targets = relNoRoot
        ? [relNoRoot]
        : virtualEpisodePaths.map((p) => toGraphRel(p, odRoot));
      if (!targets.length) {
        errors.push("虚拟项无子集 strm_path，镜像删除无法确定目标");
      }
      for (const target of targets) {
        const fileName = target.split("/").pop() || "";
        const baseName = fileName.replace(/\.strm$/i, "");
        const parentRel = target.replace(/\/[^\/]+$/, "");
        const entries = await graphListAll(env, odRoot, parentRel);
        const toRemove = entries.filter((e) => !e.dir && (e.name === fileName || e.name.startsWith(baseName + ".") || e.name.startsWith(baseName + "-")));
        for (const e of toRemove) {
          const r = await graphDelete(env, odRoot, e.rel);
          if (!r.ok) errors.push(`镜像文件删除失败 ${e.name.slice(-40)}: ${r.error || ""}`);
        }
      }
    }
    // 删除成功后向上清空目录（按内容判断，遇到非空就停）。
    // scope=dir：整个 deleteDir 已被删，从它【父目录】开始清；
    // scope=file：从被删文件所在目录开始清。
    const cleanupFrom = scope === "dir" && deleteDir
      ? deleteDir.replace(/\/[^/]+$/, "")
      : relNoRoot.replace(/\/[^/]+$/, "");
    if (cleanupFrom) await cleanupEmptyParents(env, odRoot, cleanupFrom);
  } catch (e) { errors.push(`镜像删除异常: ${e instanceof Error ? e.message : String(e)}`); }

  // 有失败 → 不删 D1，返回错误（保留条目可重试）
  if (errors.length) return json({ error: "删除未完全成功，D1 已保留", errors }, 500);

  // ---- ③ D1 删除 + 级联 ----
  const statements: { sql: string; args: (number | string)[] }[] = [];
  const affectedIds: number[] = [];
  if (type === "Series") {
    const kids = await env.DB.prepare("SELECT id FROM items WHERE series_id=?1").bind(id).all<{ id: number }>();
    for (const k of kids.results || []) affectedIds.push(k.id);
    affectedIds.push(id);
  } else if (type === "Season") {
    const kids = await env.DB.prepare("SELECT id FROM items WHERE parent_id=?1 AND type='Episode'").bind(id).all<{ id: number }>();
    for (const k of kids.results || []) affectedIds.push(k.id);
    affectedIds.push(id);
  } else if (scope === "dir" && deleteDir) {
    // 电影独占目录：把同目录的所有 item 一起删（多分片 cd1/cd2 等）
    const same = await env.DB.prepare("SELECT id FROM items WHERE substr(strm_path,1,length(?1))=?1").bind(d1DirPrefix).all<{ id: number }>();
    for (const s of same.results || []) affectedIds.push(s.id);
    if (!affectedIds.includes(id)) affectedIds.push(id);
  } else {
    affectedIds.push(id);
  }
  const uniq = [...new Set(affectedIds)];
  if (uniq.length) {
    const ph = uniq.map(() => "?").join(",");
    statements.push({ sql: `DELETE FROM items WHERE id IN (${ph})`, args: uniq });
  }
  // 用户数据：按受影响的 item id 精确清（避免误删他人）
  for (const aid of uniq) {
    const sid = String(aid);
    statements.push({ sql: "DELETE FROM user_data WHERE item_id=?1", args: [sid] });
    statements.push({ sql: "DELETE FROM play_history WHERE item_id=?1", args: [sid] });
  }
  // 逐条执行（数量少，无需 batch；用 try 包住避免单条失败中断其余清理）
  for (const { sql, args } of statements) {
    try { await env.DB.prepare(sql).bind(...args).run(); }
    catch (e) { console.error("删除 D1 失败:", sql, e); }
  }

  // warnings 用响应头带出（204 无 body），客户端/日志可见
  return new Response(null, {
    status: 204,
    headers: warnings.length ? { "X-Delete-Warning": warnings.join(" | ").slice(0, 300) } : {},
  });
}

/** 对外入口：包一层异常捕获，避免任何内部异常变成 Worker 1101（空 body 500）。 */
export async function deleteMedia(
  env: Env, user: { id: number; is_admin: number }, itemId: string,
): Promise<Response> {
  try { return await deleteMediaInner(env, user, itemId); }
  catch (e) {
    const msg = e instanceof Error ? `${e.message}` : String(e);
    console.error("删除条目异常:", itemId, msg);
    return json({ error: "删除执行异常", detail: msg.slice(0, 300) }, 500);
  }
}

/**
 * Emby 官方客户端（Hills 等）用批量接口：POST /Items/Delete?Ids=1,2,3
 * 逐个走 deleteMedia（共享同一套联动删除逻辑），返回 204。
 */
export async function deleteMediaBatch(
  env: Env,
  user: { id: number; is_admin: number },
  idsRaw: string,
): Promise<Response> {
  if (user.is_admin !== 1) return json({ error: "Forbidden" }, 403);
  // Emby item id 标准是正整数，但本项目的 Series/Season 用负数 stableId（见 stableId()）。
  // 客户端会把负数 id 原样回传给批量删除，不能按 n>0 过滤，否则整剧/季删除报 400。
  const ids = String(idsRaw || "").split(",")
    .map((s) => s.trim()).filter((s) => s !== "")
    .map((s) => Number(s)).filter((n) => Number.isFinite(n));
  if (!ids.length) return json({ error: "missing Ids" }, 400);
  const errs: string[] = [];
  for (const id of ids) {
    const r = await deleteMedia(env, user, String(id));
    if (r.status !== 204) {
      let msg = `id=${id} HTTP ${r.status}`;
      try { const j = await r.clone().json() as { error?: string; detail?: string }; if (j.error) msg += `: ${j.error}`; if (j.detail) msg += ` [${j.detail}]`; } catch { /* ignore */ }
      errs.push(msg);
    }
  }
  if (errs.length) return json({ error: "部分删除失败", errors: errs }, 500);
  return new Response(null, { status: 204 });
}

/** 等待 139 异步任务落定（batchTrash/batchMove 都返回 taskId，不等待会被判成功但没真删）。 */
async function wait139Task(env: Env, account: string, taskId: string): Promise<void> {
  const { proxyApi } = await import("../drives/drive139");
  for (let i = 0; i < 12; i += 1) {
    await new Promise((r) => setTimeout(r, 800));
    const r = await proxyApi(env, "/task/get", { taskId }, account).catch(() => null);
    const d = r?.data as { taskInfo?: { status?: string }; status?: string } | undefined;
    const st = String(d?.taskInfo?.status || d?.status || "");
    if (/^succeed$/i.test(st)) return;
    if (/^(fail|failed|error)$/i.test(st)) {
      console.error("139 删除任务失败:", taskId, st);
      return;
    }
  }
  console.warn("139 删除任务轮询超时（稍后可能自行落定）:", taskId);
}

/** 139 网盘侧：删除后向上清理空目录（best-effort）。
 *  @param folderPath 刚被删掉的文件夹的原生网盘路径（如 /测试/整理后/电影/剧情/戏台 (2025)），
 *                    从它的父目录开始向上逐级校验真空才删。 */
async function cleanup139EmptyParents(env: Env, account: string, folderPath: string): Promise<void> {
  const { listDir, proxyApi } = await import("../drives/drive139");
  const cleaned = String(folderPath || "").replace(/^\/+|\/+$/g, "");
  const slash = cleaned.lastIndexOf("/");
  // folderPath 是刚被删掉的文件夹；从它的【父目录】开始往上清。
  let cur = slash >= 0 ? cleaned.slice(0, slash) : "";
  for (let i = 0; i < 30; i += 1) { // 防御上限，正常远达不到
    const segs = cur.split("/").filter(Boolean);
    if (segs.length <= 1) break; // 只剩第一段（顶层大类）→ 保留不删
    const name = segs[segs.length - 1];
    const parentPath = "/" + segs.slice(0, -1).join("/");
    const entries = await listDir(env, parentPath, account).catch(() => null);
    if (entries === null) break; // 列失败 → 停
    const self = entries.find((e) => e.isDir && e.name === name);
    if (!self?.id) break; // 目录已不在 → 停
    const kids = await listDir(env, "/" + cur, account).catch(() => null);
    if (kids === null || kids.length > 0) break; // 列失败或非空 → 停
    const r = await proxyApi(env, "/recyclebin/batchTrash", { fileIds: [self.id] }, account);
    const rd = r.data as { code?: string } | undefined;
    const code = rd ? String(rd.code ?? "") : "";
    if (!r.ok || (code && code !== "0000" && code !== "0")) break; // 业务失败 → 停
    cur = segs.slice(0, -1).join("/"); // 继续上一级
  }
}

/** 删除后向上清空目录（按内容判断，不用写死深度/层数）：
 *  从 baseDir 开始逐级向上，只要「空」就删，遇到「有内容」立刻停；
 *  保留路径第一段（最顶层大类，如 139/115/B站/片片）不删，作为安全底线。
 *  对齐 QMS 精神——靠内容判断停止，而非深度门槛。
 *  纯 best-effort：任何失败都静默跳过，不影响主删除。 */
async function cleanupEmptyParents(env: Env, odRoot: string, baseDir: string): Promise<void> {
  let cur = String(baseDir || "").replace(/^\/+|\/+$/g, "");
  const guard = 30; // 防御性上限，正常远达不到；防止意外死循环
  for (let i = 0; i < guard; i += 1) {
    const segs = cur.split("/").filter(Boolean);
    if (segs.length <= 1) break; // 只剩第一段（大类根）→ 保留不删
    try {
      const { graphIsEmpty, graphDelete } = await import("../infra/graph");
      if (!await graphIsEmpty(env, odRoot, cur)) break; // 非空（或列失败）→ 停止
      const r = await graphDelete(env, odRoot, cur);
      if (!r.ok) break; // 删失败也停止
    } catch { break; }
    cur = segs.slice(0, -1).join("/"); // 继续上一级
  }
}
