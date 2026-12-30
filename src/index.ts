import { facetIdOf } from "./emby/shared";
import { handleJavdb } from "./javdb";
import { Fetcher } from "./infra/fetcher";
export { Fetcher };
import { handleJav50Sub, handleJav50Work, handleJavzimuSub, handleSubtitleCatSub } from "./infra/subtitles";
import { loadToken, refreshDue115 } from "./drives/v115";
import { scrapeGetConfig, scrapeSaveConfig, scrapeTrigger, scrapeRuns, scrapeRecords, scrapeBrowse, scrapeUpdateRecord, scrapeAccounts } from "./api/scrape";
import { embyAuthenticate, embyBoxSetDetail, embyDeleteItem, embyDeleteItems, embyEpisodes, embyFilters, embyImage, embyItemImages, embyItemDetail, embyItems, embyVideo139, embyTrailerStream, embyTrailerItem, embyTrailerPlaybackInfo, embyExternalUrls, embyRemoteImages, embyLocalTrailers, embyLatest, embyLogout, embyPlaybackInfo, embyPlaying, embyPublicUsers, embySeasons, embySimilar, embyNextUp, embyAncestorsFull, embyCounts, embyUserRoot, embyPerson, embyPersons, embyPersonItems, embySubtitle, embyResume, embyFavorite, embyPlayed, embyHideFromResume, embySessions, embyStream, embyDownload, embyV115Video, embyUser, embyViews, edgeJson, filterFacet, searchHints, emptyResult, requireUser } from "./emby/index";
import { webLiveTvM3u } from "./api/web/livetv";
import { liveChannelItems, liveTvInfo } from "./emby/livetv";
import { libraryRootGet, libraryRootSave, libraryRootBrowse, libraryRootMkdir, onedriveCredentials, onedriveTest } from "./infra/syncroot";
import type { Env, UserRow } from "./infra/types";
import { intParam, json, normalizeEmbyRequest, redactQuery, redactSecret, tokenFromRequest, SERVER_ID } from "./infra/util";
import { allowedLibs, canAccessLib, itemLibraryId } from "./infra/perms";
import { webMedia, webRepoList, webConfig, webItems, webItemSource, webLibraries, webHistory, webCreateLibrary, webUpdateLibrary, webDeleteLibrary, webTrigger, webLogin, webChangePassword, webListUsers, webCreateUser, webDeleteUser, webSetUserLibraries, webDebug, webPlayLog, webPlayCheck, webSyncDirs, webSyncDirsSave, webEditUser, webHome, webAuthLog, webGhBlob, webReqLog, ciAuthorized, webNotify139, webNotify139Token } from "./api/web";
import { webV115AuthStart, webV115AuthPoll, webV115Apps, webV115Status, webV115Refresh, webV115Clear, webV115Browse, webV115Raw } from "./api/web/v115";
import { webDriveAccounts, webDrive139Auth, webDrive139Debug, webDrive139Browse, webDrive139QrStart, webDrive139QrPoll, webDrive139Refresh, webCi139Proxy, webOpenListAccounts, webOpenListBrowse } from "./api/web/drives";
import { webActors, webActorDetail, webActorAvatars, webActorSetAvatar, webActorsRefresh, webGfriendPreview } from "./api/web/actors";


const WORKER_VERSION = "p0-security-20261202";

/* ------------------------------------------------------------------ *
 * CORS
 *
 * 以前无条件回 `Access-Control-Allow-Origin: *`：任何网页都能用用户
 * 浏览器里的 token 调这套 API（而 token 还允许走 query 传递）。
 * 现在只回「同源」或 ALLOWED_ORIGINS 白名单内的 Origin；
 * 原生 Emby 客户端不发 Origin，本来也不需要 CORS 头。
 * ------------------------------------------------------------------ */
function corsAllowOrigin(request: Request, env: Env): string {
  const origin = request.headers.get("Origin") || "";
  if (!origin) return "";
  try {
    const self = new URL(request.url);
    const o = new URL(origin);
    // 同 host 也要同协议：只比 host 的话，若服务同时可从 http 访问，
    // 恶意 http 页面可以带凭证访问 https 服务（CORS 同源判定必须 scheme+host+port）
    if (o.host === self.host && o.protocol === self.protocol) return origin;
  } catch {
    return "";
  }
  const allowList = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))   // 白名单带结尾斜杠会静默失配，统一去掉
    .filter(Boolean);
  return allowList.includes(origin.replace(/\/+$/, "")) ? origin : "";
}

function corsHeadersFor(request: Request, env: Env): Record<string, string> {
  const allowOrigin = corsAllowOrigin(request, env);
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS, HEAD",
    // Emby 网页客户端会带一堆 X-Emby-* 自定义头，预检里必须列全，
    // 否则报的不是 CORS origin 错误而是「请求头不被允许」，很难查。
    "Access-Control-Allow-Headers": [
      "Authorization",
      "Content-Type",
      "api_key",
      "apikey",
      "X-Emby-Token",
      "X-Emby-Authorization",
      "X-Emby-Client",
      "X-Emby-Client-Version",
      "X-Emby-Device-Id",
      "X-Emby-Device-Name",
      "X-Emby-UserId",
      "X-Emby-Language",
      "X-MediaBrowser-Token",
    ].join(", "),
    "Access-Control-Max-Age": "86400",
  };
  if (allowOrigin) {
    headers["Access-Control-Allow-Origin"] = allowOrigin;
    headers["Access-Control-Allow-Credentials"] = "true";
    // 只在真正按 Origin 变化时才加 Vary，避免把静态资源的边缘缓存拆碎
    headers.Vary = "Origin";
  }
  return headers;
}

function withHeader(response: Response, name: string, value: string): Response {
  const headers = new Headers(response.headers);
  headers.set(name, value);
  const nullBody = response.status === 204 || response.status === 304;
  return new Response(nullBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/* ------------------------------------------------------------------ *
 * 日志脱敏
 *
 * auth_log / req_log 里的 token、Authorization 头、query 中的密码，
 * 以前原样返回给管理页。这里在响应侧统一打码；写库侧也不应存明文。
 * ------------------------------------------------------------------ */
const SENSITIVE_LOG_KEY = /^(token|auth|authorization|auth_hdr|x-emby-authorization|password|pw|pwd|api_key|apikey|secret)$/i;

function redactJsonValue(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactJsonValue(v, k);
    }
    return out;
  }
  if (typeof value === "string") {
    if (key === "query") return redactQuery(value);
    if (SENSITIVE_LOG_KEY.test(key)) return redactSecret(value, 6);
  }
  return value;
}

async function redactLogResponse(response: Response): Promise<Response> {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("json")) return response;
  try {
    const data = await response.json();
    // 保留原响应头（Content-Type 等），并强制不缓存诊断日志
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(JSON.stringify(redactJsonValue(data)), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return response;
  }
}

function systemInfo(): Response {
  return json({
    ServerName: "Rust-Em",
    Version: "4.8.0.0",
    Id: SERVER_ID,
    OperatingSystem: "Cloudflare Workers",
    OperatingSystemDisplayName: "Cloudflare Workers",
    HasPendingRestart: false,
    IsShuttingDown: false,
    SupportsLibraryMonitor: false,
    SupportsHttps: true,
    HttpServerPortNumber: 443,
    // Emby/Jellyfin 官方客户端靠这些字段识别服务器类型与能力；
    // 之前缺失会被当成未知服务或落入兼容模式
    ProductName: "Emby Server",
    ApiVersion: "4.8.0.0",
    WebSocketPortNumber: 443,
    LocalAddress: "",       // 由客户端当前连接的 host 决定，留空让它用当前地址
    WANAddress: "",
    // 部分国产 Emby 客户端(Yamby 系)靠 System/Info 的能力字段决定是否显示直播入口
    SupportsLiveTv: true,
    EnableLiveTvAccess: true,
    // 标准 Emby SystemInfo 的无害元数据字段（不影响连接，补齐结构让严格客户端满意）
    CanLaunchWebBrowser: false, CanSelfRestart: true, CanSelfUpdate: false,
    HasImageEnhancers: false, HasUpdateAvailable: false,
    SupportsAutoRunAtStartup: false, SupportsLocalPortConfiguration: true, SupportsWakeServer: false,
    SystemUpdateLevel: "Release",
    HttpsPortNumber: 443,
  });
}

function publicInfo(): Response {
  return json({
    ServerName: "Rust-Em",
    Version: "4.8.0.0",
    Id: SERVER_ID,
    OperatingSystem: "Cloudflare Workers",
    StartupWizardCompleted: true,
    ProductName: "Emby Server",
    ApiVersion: "4.8.0.0",
  });
}

/**
 * Emby 服务端是 ASP.NET，路由**大小写不敏感**。
 * 官方安卓客户端请求的是 /emby/system/info/public（全小写），
 * 我们按 PascalCase 精确比较 -> 匹配不到 -> 落到需鉴权的兜底分支 -> 登录前就 401，
 * 客户端表现为「unauthorized」。
 * 只归一「路由词」，id 段（数字、folder_/tag_/person_ 前缀）保持原样。
 */
const EMBY_ROUTE_CANON: Record<string, string> = {
  system: "System", info: "Info", public: "Public", ping: "Ping",
  users: "Users", me: "Me", views: "Views", userviews: "UserViews",
  items: "Items", counts: "Counts", filters: "Filters", filters2: "Filters2",
  latest: "Latest", resume: "Resume", root: "Root", children: "Children",
  shows: "Shows", seasons: "Seasons", episodes: "Episodes", nextup: "NextUp",
  persons: "Persons", genres: "Genres", tags: "Tags", years: "Years",
  studios: "Studios", officialratings: "OfficialRatings",
  sessions: "Sessions", playing: "Playing", progress: "Progress", stopped: "Stopped",
  images: "Images", primary: "Primary", backdrop: "Backdrop", logo: "Logo",
  thumb: "Thumb", banner: "Banner", videos: "Videos", stream: "stream",
  subtitles: "Subtitles", download: "Download", file: "File",
  favoriteitems: "FavoriteItems", playeditems: "PlayedItems", playingitems: "PlayingItems",
  delete: "Delete",
  userdata: "UserData", hidefromresume: "HideFromResume",
  auth: "Auth", keys: "Keys", branding: "Branding", configuration: "Configuration",
  css: "Css", displaypreferences: "DisplayPreferences", library: "Library",
  mediafolders: "MediaFolders", virtualfolders: "VirtualFolders",
  scheduledtasks: "ScheduledTasks", activitylog: "ActivityLog", entries: "Entries",
  plugins: "Plugins", packages: "Packages", quickconnect: "QuickConnect",
  enabled: "Enabled", similar: "Similar", ancestors: "Ancestors",
  localtrailers: "LocalTrailers", playbackinfo: "PlaybackInfo",
  authenticatebyname: "AuthenticateByName", boxsets: "BoxSets", intros: "Intros",
  movies: "Movies", refreshlibrary: "RefreshLibrary", running: "Running",
  search: "Search", hints: "Hints", logout: "Logout", refresh: "Refresh",
  remoteimages: "RemoteImages", remotesearch: "RemoteSearch", apply: "Apply",
  mediasegments: "MediaSegments", endpoint: "Endpoint", groupingoptions: "GroupingOptions",
  activeencodings: "ActiveEncodings", trickplay: "Trickplay", master: "master",
};

/**
 * 官方 Emby 安卓/桌面客户端是 WebView 外壳，连服务器前会先拉服务端的 Web 客户端资源
 * （/web/index.html、/web/manifest.json、/web/strings/en-US.json）。
 * 这些是公开静态资源，不能走鉴权；我们没有完整的 Emby Web 客户端，
 * 就把它指到本服务自带的网页端，至少让 WebView 能落到一个可用的界面。
 */
function embyWebAsset(path: string): Response {
  if (path.startsWith("/web/strings/") || path === "/web/config.json") {
    return new Response("{}", {
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=600" },
    });
  }
  if (path === "/web/manifest.json") {
    return new Response(JSON.stringify({
      name: "Rust-Em", short_name: "Rust-Em", start_url: "/", display: "standalone",
      background_color: "#101418", theme_color: "#101418", icons: [],
    }), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
  }
  if (path === "/web/index.html" || path === "/web" || path === "/web/") {
    return new Response(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>Rust-Em</title></head><body style="background:#101418;color:#e8ecf1;font:15px/1.6 system-ui;padding:24px">` +
      `<p>Rust-Em 媒体服务器</p><p><a style="color:#4ea1ff" href="/">进入网页端</a></p>` +
      `<script>location.replace("/");</script></body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" } },
    );
  }
  return new Response("", { status: 404 });
}

/**
 * 解析 /Users/{uid}/... 里的 uid。
 * 之前这些路由一律用登录者自己的 user.id，管理员替某个用户操作（收藏/已看/隐藏续看）
 * 会被写到管理员自己账号上，路径里的 uid 被完全忽略。
 */
async function resolveTargetUser(
  env: Env, segments: string[], user: UserRow,
): Promise<{ id: number; isAdmin: boolean } | Response> {
  const target = Number(segments[1]) || 0;
  if (!target || target === user.id) return { id: user.id, isAdmin: user.is_admin === 1 };
  if (user.is_admin !== 1) return json({ error: "forbidden" }, 403);
  const t = await env.DB.prepare("SELECT id, is_admin FROM users WHERE id = ?1")
    .bind(target).first<{ id: number; is_admin: number }>();
  if (!t) return json({ error: "not found" }, 404);
  return { id: Number(t.id), isAdmin: Number(t.is_admin) === 1 };
}

async function handleEmby(request: Request, env: Env, rawSegments: string[], ctx?: ExecutionContext): Promise<Response> {
  const method = request.method;
  // Web 客户端资源（公开，免鉴权）：官方客户端 WebView 会先请求这些
  if (/^\/web(\/|$)/i.test(`/${rawSegments.join("/")}`)) {
    return embyWebAsset(`/${rawSegments.join("/").toLowerCase()}`);
  }
  // 路由词大小写归一（id 段保持原样）
  const segments = rawSegments.map((seg) => EMBY_ROUTE_CANON[seg.toLowerCase()] ?? seg);
  const path = `/${segments.join("/")}`;

  if (path === "/System/Info/Public") return edgeJson(request, ctx, 0, 3600, async () => publicInfo());
  if (path === "/System/Info") return edgeJson(request, ctx, 0, 3600, async () => systemInfo());
  // Ping 用于探活，缓存要短（1 小时会掩盖宕机）
  if (path === "/System/Ping") return edgeJson(request, ctx, 0, 30, async () => json("Emby Server"));
  // 标准 Emby：/System/Endpoint 服务器地址探测（返回当前请求 host）
  if (path === "/System/Endpoint") return json({ IsLocal: true, IsInNetwork: true });
  if (path === "/Users/Public") return embyPublicUsers(env);
  if (path === "/Users/AuthenticateByName" && method === "POST") return embyAuthenticate(request, env);
  if (path === "/Auth/Keys") return json({ Items: [], TotalRecordCount: 0, StartIndex: 0 });
  if (path === "/115/url/video" && method === "GET") return embyV115Video(request, env, ctx);
  // 139 的播放路由曾被挂在 115 命名空间下（/115/url/video139），导致 strm 内容看起来是 115。
  // 现在提供正式路径 /139/url/video，旧路径保留兼容（已生成的 strm 仍能播）。
  if (path === "/139/url/video" && method === "GET") return embyVideo139(request, env, ctx);
  if (path === "/115/url/video139" && method === "GET") return embyVideo139(request, env, ctx);
  // 预告片代理：仅预告片走 CF 流量，正片永远 302 直连
  if (segments[0] === "Trailer" && segments.length === 3 && segments[2] === "stream") return embyTrailerStream(request, env, segments[1]);
  if (path === "/Sessions/Logout" && method === "POST") return embyLogout(request, env);
  // 客户端能力上报 / 离线同步：官方安卓客户端会调，没有返回会显示错误
  if (path.startsWith("/Sessions/Capabilities")) return new Response(null, { status: 204 });
  if (path === "/Sync/Items/Ready") return json({ Items: [], TotalRecordCount: 0 });
  if (path === "/Sync/data") return json({});
  // DisplayPreferences：标准字段 + POST 持久化（按 user/client/displayPreferencesId 存 settings）
  if (path.startsWith("/DisplayPreferences/")) {
    const dpId = decodeURIComponent(segments[1] || "default");
    const q = new URL(request.url).searchParams;
    const client = (q.get("Client") || "emby").toLowerCase();
    const uid = q.get("UserId") || "default";
    const key = `disp_${uid}_${client}_${dpId}`;
    const defaults = {
      Id: dpId, ViewType: "Poster", SortBy: "SortName", SortOrder: "Ascending",
      PrimaryImageHeight: 250, PrimaryImageWidth: 250, ScrollDirection: "Horizontal",
      IndexBy: "", RememberIndexing: false, RememberSorting: true,
      ShowBackdrop: true, ShowSidebar: true, CustomPrefs: {}, Client: client,
    };
    if (method === "POST") {
      let body: Record<string, unknown> = {};
      try { body = await request.clone().json() as Record<string, unknown>; } catch { /* 空body */ }
      await env.DB.prepare("INSERT INTO settings (key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(key, JSON.stringify({ ...defaults, ...body, Id: dpId, Client: client })).run();
      return new Response(null, { status: 204 });
    }
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1").bind(key).first<{ value: string }>();
    if (row?.value) { try { return json({ ...defaults, ...JSON.parse(row.value) }); } catch { /* 坏数据用默认 */ } }
    return json(defaults);
  }

  // 字幕：/Videos/{id}/Subtitles/{idx}/Stream[.ext]、/Items/{id}/Subtitles/...
  // 网易爆米花取外挂字幕时不带 token（实测 req_log 401，CapyPlayer 带 token 200），
  // 和图片一样做宽松鉴权：带 token 按用户权限校验，没带 token 按 IMG_AUTH 放行。
  if ((segments[0] === "Videos" || segments[0] === "videos" || segments[0] === "Items")
      && segments.length >= 4 && segments[2] === "Subtitles") {
    const fmt = (segments[segments.length - 1].match(/^Stream\.(\w+)$/) || [])[1] || "";
    const subMode = (env.IMG_AUTH || "warn").toLowerCase();
    const subToken = tokenFromRequest(request);
    const subViewer = subToken ? await requireUser(request, env) : null;
    if (subMode === "enforce" && !subViewer) return json({ error: "Unauthorized" }, 401);
    return withHeader(
      await embySubtitle(env, segments[1], segments[3], "", subViewer?.id ?? 1, subViewer?.is_admin !== 0, fmt),
      "X-Sub-Auth", subViewer ? "token" : "no-token");
  }
  // 带 source_id 的字幕路径：/Videos/{id}/{sourceId}/Subtitles/{idx}/Stream[.ext]
  // segments = [Videos, id, sourceId, Subtitles, idx, Stream]
  // 索引在 segments[4]，segments[5] 是 "Stream"（之前误把 Stream 当索引用，导致 404）
  if ((segments[0] === "Videos" || segments[0] === "videos")
      && segments.length >= 6 && segments[3] === "Subtitles") {
    // 带上 sourceId（如 31654_cd1），多分片才能取到该分片自己的流
    const fmt = (segments[segments.length - 1].match(/^Stream\.(\w+)$/) || [])[1] || "";
    const subMode = (env.IMG_AUTH || "warn").toLowerCase();
    const subToken = tokenFromRequest(request);
    const subViewer = subToken ? await requireUser(request, env) : null;
    if (subMode === "enforce" && !subViewer) return json({ error: "Unauthorized" }, 401);
    return withHeader(
      await embySubtitle(env, segments[1], segments[4], segments[2], subViewer?.id ?? 1, subViewer?.is_admin !== 0, fmt),
      "X-Sub-Auth", subViewer ? "token" : "no-token");
  }

  // 图片接口
  // 原实现【完全不鉴权】（为了 Yamby 等不带 token 取图的客户端），而 item id 是自增
  // 整数 -> 遍历 id 就能拿到所有库（含无权库）的海报。现在：
  //   带了 token -> 按用户校验库权限；
  //   没带 token -> 按 IMG_AUTH：warn（默认，放行 + 响应头标记）/ enforce（401）。
  // 注意：没带 token 时不调用 requireUser —— 它在 401 路径会写 auth_log，
  // 而图片请求量很大，不能把这条廉价路径变成写放大。
  // 标准 Emby：/Items/{id}/Images 返回 ImageInfo[]（元数据，非二进制）
  if (method === "GET" && segments[0] === "Items" && segments.length === 3 && segments[2] === "Images") {
    return embyItemImages(env, segments[1]);
  }
  if (method === "GET" || method === "HEAD") {
    const isItemImage = segments[0] === "Items"
      && (segments.length === 4 || segments.length === 5) && segments[2] === "Images";
    const isUserOrPersonImage = (segments[0] === "Users" || segments[0] === "Persons")
      && segments.length >= 4 && segments[2] === "Images";
    // 标准 Emby：/Genres/{name}/Images/{imageType}（OpenAPI 有此端点，无 /Tags 版本）
    const isFacetImage = segments[0] === "Genres"
      && segments.length >= 4 && segments[2] === "Images";
    const isBoxSetImage = segments[0] === "BoxSets"
      && segments.length >= 4 && segments[2] === "Images";
    if (isItemImage || isUserOrPersonImage || isFacetImage || isBoxSetImage) {
      const q = new URL(request.url).searchParams;
      // 只有 item 图片才有 index 概念；用户/演员图保持原来的「不传 index」
      const index = isItemImage
        ? (segments.length === 5
          ? (Number(segments[4]) || undefined)
          : (Number(q.get("index")) || undefined))
        : undefined;
      const size = {
        w: intParam(new URL(request.url), "maxWidth", 0),
        h: intParam(new URL(request.url), "maxHeight", 0),
      };
      // /Persons/{名字}/Images/Primary：Hills 等客户端按演员姓名取头像（不是 Items/person_<enc>）。
      // 以前直接把「名字」丢给 embyImage → 当普通 item id 查不到 → 200 返回 1x1 占位图，
      // 客户端头像是空白。这里补上内部 person_ 前缀（已是 person_ 前缀或数字 id 则不动）。
      let imgId = segments[1];
      if (segments[0] === "Persons") {
        let dec = imgId;
        try { dec = decodeURIComponent(imgId); } catch { /* keep */ }
        if (!/^person_/i.test(dec) && !/^\d+$/.test(dec) && !/^[0-9a-f]{8}-/.test(dec)) imgId = "person_" + imgId;
      }
      if (segments[0] === "Genres") {
        let dec = imgId;
        try { dec = decodeURIComponent(imgId); } catch { /* keep */ }
        if (!dec.startsWith("genre_") && !dec.startsWith("fh_") && !/^[0-9a-f]{8}-/.test(dec)) imgId = "genre_" + dec;
      }
      const imgToken = tokenFromRequest(request);
      const viewer = imgToken ? await requireUser(request, env) : null;
      const imgMode = (env.IMG_AUTH || "warn").toLowerCase();
      if (!viewer) {
        if (imgMode === "enforce") return json({ error: "Unauthorized" }, 401);
        const res = await embyImage(env, imgId, segments[3], index, ctx, size, 1, true);
        return withHeader(res, "X-Img-Auth", imgToken ? "invalid-token" : "no-token");
      }
      // 只有数字 id 才对应 items 表；person_/genre_/tag_/boxset_/lib_ 前缀由 embyImage 自己处理
      if (isItemImage && /^\d+$/.test(segments[1])) {
        // 两次查询互不依赖：并行发出，少一个 D1 往返（普通用户原来串行两次）
        const [libs, libId] = await Promise.all([
          allowedLibs(env, viewer.id, viewer.is_admin),
          itemLibraryId(env, segments[1]),
        ]);
        if (libId !== null && !canAccessLib(libs, libId)) return json({ error: "Forbidden" }, 403);
      }
      return embyImage(env, imgId, segments[3], index, ctx, size, viewer.id, viewer.is_admin === 1);
    }
  }

  // CI 专用接口：用 X-CI-Token 共享密钥鉴权，不走 Emby 用户鉴权（必须在 gate 之前）
  if (path === "/139/api" && method === "POST") return webCi139Proxy(request, env);

  // Emby 的 Branding 是公开接口（登录页就用），必须在鉴权之前返回，
  // 否则客户端拿到 401 会认为服务器不可用，表现为「登录没反应」
  if (path === "/Branding/Configuration") {
    return json({ LoginDisclaimer: "", CustomCss: "", SplashscreenEnabled: false });
  }
  if (path === "/Branding/Splashscreen") return new Response(null, { status: 204 });

  const user = await requireUser(request, env);
  if (!user) return json({ error: "Unauthorized" }, 401);

  // Emby 客户端用 /Users/Me 拿当前登录用户
  if (path === "/Users/Me") return embyUser(env, String(user.id));

  // 与 rust-em effective_user 一致：/Users/{id}/... 只能访问自己，
  // 管理员可访问他人（之前只放行 id===1，导致其它管理员看自己以外的库会 403）。
  if (segments[0] === "Users" && segments.length >= 2 && /^\d+$/.test(segments[1])) {
    const targetUid = Number(segments[1]);
    if (targetUid !== user.id && user.is_admin !== 1) {
      return json({ error: "Forbidden" }, 403);
    }
  }

  // Emby 标准接口：/UserViews?UserId=xxx 与 /Users/{id}/Views 等价
  if (path === "/UserViews") {
    const q = new URL(request.url);
    const uid = Number(q.searchParams.get("UserId") || 0) || user.id;
    if (uid !== user.id && user.is_admin !== 1) return json({ error: "Forbidden" }, 403);
    return embyViews(env, String(uid), user.is_admin === 1);
  }

  if (path === "/Sessions" && method === "GET") return embySessions(env, user);
  if (path === "/Sessions/Playing" && method === "POST") return embyPlaying(request, env, user);
  if (path === "/Sessions/Playing/Progress" && method === "POST") return embyPlaying(request, env, user);
  // Emby/Jellyfin 客户端也用 /Videos/{id}/Progress 上报进度（id 在路径里，body 可能没有 ItemId）
  if (segments.length === 3 && segments[0] === "Videos" && segments[2] === "Progress" && method === "POST")
    return embyPlaying(request, env, user, false, segments[1]);
  if (segments.length === 3 && segments[0] === "Items" && segments[2] === "Progress" && method === "POST")
    return embyPlaying(request, env, user, false, segments[1]);
  if (path === "/Sessions/Playing/Stopped" && method === "POST") return embyPlaying(request, env, user, true);
  // 标准 Emby：/Sessions/Playing/Ping 播放心跳（必填 playSessionId），回 204
  if (path === "/Sessions/Playing/Ping" && method === "POST") return new Response(null, { status: 204 });

  // /Items/Filters 与 /Genres 同源（筛选维度），同样缓存 300s；
  // 之前没缓存，客户端每次进筛选页都要全表 DISTINCT 扫描（实测 1.3s+）
  if (path === "/Items/Filters")
    return edgeJson(request, ctx, user.id, 300, () => embyFilters(env, new URL(request.url), user, true));
  if (path === "/Items/Filters2")
    return edgeJson(request, ctx, user.id, 300, () => embyFilters(env, new URL(request.url), user, false));
  // 筛选维度：从 D1 真实数据生成（对齐 rust-em）
  const facetCache = (fn: () => Promise<Response>) => edgeJson(request, ctx, user.id, 300, fn);
  if (path === "/Genres") return facetCache(() => filterFacet(env, "genres", "genre", new URL(request.url), user));
  if (path === "/Tags") return facetCache(() => filterFacet(env, "tags", "tag", new URL(request.url), user));
  if (path === "/Years") return facetCache(() => filterFacet(env, "year", "year", new URL(request.url), user));
  // 该库无 studios/mpaa 列，返回空数组兜底（客户端可接受）
  if (path === "/Studios" || path === "/OfficialRatings") return emptyResult();
  if (path === "/Search/Hints") return edgeJson(request, ctx, user.id, 60, () => searchHints(env, new URL(request.url), user));
  if (path === "/Items/Counts") return edgeJson(request, ctx, user.id, 60, () => embyCounts(env, new URL(request.url), user));
  // LiveTV：频道列表（严格 9 字段，标准 Emby 基准）
  // 必须走 edgeJson 缓存：liveChannelItems 有 D1 查询，不缓存并发请求会触发限流 → 503。
  if (path === "/LiveTv/Channels") return edgeJson(request, ctx, user.id, 60, async () => {
    const items = await liveChannelItems(env, user.id);
    return json({ Items: items, TotalRecordCount: items.length });
  });
  // 标准 Emby：/LiveTv/Channels/{channelId} 返回频道详情（比列表多字段）
  if (segments[0] === "LiveTv" && segments[1] === "Channels" && segments.length === 3) {
    return edgeJson(request, ctx, user.id, 60, async () => {
      const { loadLiveChannels } = await import("./api/web/livetv");
      const { channelByPublicId, channelDetailDto } = await import("./emby/livetv");
      const channels = await loadLiveChannels(env);
      const cid = decodeURIComponent(segments[2]);
      const found = channelByPublicId(channels, cid);
      if (!found) return json({ error: "not found" }, 404);
      const fav = await env.DB.prepare("SELECT 1 AS x FROM user_data WHERE user_id=?1 AND item_id=?2 AND is_favorite=1").bind(user.id, cid).first<{ x: number }>().catch(() => null);
      return json(channelDetailDto(found.ch, found.index, !!fav));
    });
  }
  // 标准 LiveStreams/Open：CapyPlayer 等按 RequiresOpening 流程调用，
  // 之前404导致客户端退回直连源站发 Range→Invalid byte-range response 播放失败。
  if (path === "/LiveStreams/Open" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { OpenToken?: string };
    const token = String(body.OpenToken || "");
    // OpenToken 格式: {token}_{channelPublicId}_{msId}
    const parts = token.split("_");
    const channelId = parts.length >= 3 ? parts[1] : "";
    if (!channelId) return json({ error: "invalid OpenToken" }, 400);
    const { loadLiveChannels } = await import("./api/web/livetv");
    const { channelByPublicId, channelLiveStreamSource } = await import("./emby/livetv");
    const channels = await loadLiveChannels(env);
    const found = channelByPublicId(channels, channelId);
    if (!found) return json({ error: "not found" }, 404);
    return json({ MediaSource: channelLiveStreamSource(found.ch, found.index) });
  }
  if (path === "/LiveStreams/Close" && method === "POST") return new Response(null, { status: 204 });
  // 标准 Emby：/LiveTv/Info（基准只有 IsEnabled + EnabledUsers，无 Services）
  if (path === "/LiveTv/Info") return edgeJson(request, ctx, user.id, 60, async () => json(await liveTvInfo(env)));
  // 标准 Emby：TunerHosts（照抄基准：m3u tuner）
  if (path === "/LiveTv/TunerHosts") return edgeJson(request, ctx, user.id, 60, async () => json([{
    Id: "762ef538ed96498c942aedad6edad275",
    Url: (await (await import("./infra/db")).getSetting(env, "livetv_m3u_url")) || "",
    Type: "m3u", FriendlyName: "M3U",
    SetupUrl: "configurationpage?name=m3utuner",
    ImportFavoritesOnly: false, PreferEpgChannelImages: true, PreferEpgChannelNumbers: false,
    AllowHWTranscoding: true, AllowMappingByNumber: false, ImportGuideData: true,
    TunerCount: 0, DataVersion: 2,
  }]));
  if (path === "/LiveTv/TunerHosts/Types") return edgeJson(request, ctx, user.id, 60, async () => json([{ Name: "M3U", Id: "m3u" }]));
  // 标准 Emby 直播辅助端点：纯M3U无录制/定时器数据，返回空列表（标准允许），避免客户端探测404报错。
  if (/^\/LiveTv\/(Programs\/Recommended|Recordings(\/Folders)?|Timers|SeriesTimers)$/.test(path)) {
    return edgeJson(request, ctx, user.id, 60, async () => json({ Items: [], TotalRecordCount: 0 }));
  }
  // 纯M3U无录制/定时器，但客户端会探测这些端点：返回标准空结构，避免404
  if (path === "/LiveTv/ListingProviders" && method === "GET") return edgeJson(request, ctx, user.id, 60, async () => {
    const { getSetting } = await import("./infra/db");
    const epgUrl = (await getSetting(env, "livetv_epg_url")) || "";
    if (!epgUrl) return json([]);
    // 标准 Emby 实测：返回已配的 xmltv provider（Id/Path/Type + 空分类数组）。
    return json([{
      Name: "XmlTV", SetupUrl: "configurationpage?name=xmltv",
      Id: "f785121cd1794fc3ad97d82f1d637c9f", Type: "xmltv", Path: epgUrl,
      EnabledTuners: [], EnableAllTuners: true,
      NewsCategories: [], SportsCategories: [], KidsCategories: [], MovieCategories: [], ChannelMappings: [],
    }]);
  });
  if (path === "/LiveTv/ListingProviders/SchedulesDirect/Countries") return edgeJson(request, ctx, user.id, 3600, async () => json({}));
  if (path === "/LiveTv/Tuners/Discvover") return edgeJson(request, ctx, user.id, 60, async () => json([]));
  if (path === "/LiveTv/ChannelMappings" && method === "POST") return json({ IsManualMapping: false });
  if (path === "/LiveTv/Timers/Defaults") return edgeJson(request, ctx, user.id, 3600, async () => json({
    RecordAnyTime: true, SkipEpisodesInLibrary: true, MatchExistingItemsWithAnyLibrary: true,
    RecordAnyChannel: true, KeepUpTo: 0, MaxRecordingSeconds: 0, RecordNewOnly: true,
    ChannelIds: [], Days: ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"],
    ImageTags: {}, Keywords: [], TimerType: "DateTime", Type: "SeriesTimer", ServerId: SERVER_ID,
    Priority: 0, PrePaddingSeconds: 0, PostPaddingSeconds: 0,
    IsPrePaddingRequired: false, IsPostPaddingRequired: false, KeepUntil: "UntilDeleted",
  }));
  // 标准 ListingProviders/Default 默认分类（照抄官方 Emby 4.8）
  if (path === "/LiveTv/ListingProviders/Default") return edgeJson(request, ctx, user.id, 3600, async () => json({
    EnabledTuners: [], EnableAllTuners: true,
    NewsCategories: ["news", "journalism", "documentary", "current affairs"],
    SportsCategories: ["sports", "basketball", "baseball", "football"],
    KidsCategories: ["kids", "family", "children", "childrens", "disney"],
    MovieCategories: ["movie"], ChannelMappings: [],
  }));
  // LiveTV：EPG 节目单（来自 XMLTV，缓存在 D1）
  if (path === "/LiveTv/GuideInfo") return edgeJson(request, ctx, user.id, 60, async () => {
    const { loadLivePrograms } = await import("./api/web/livetv");
    const programs = await loadLivePrograms(env);
    return json({
      StartDate: programs.length ? new Date(Math.min(...programs.map((p) => p.start))).toISOString() : new Date().toISOString(),
      EndDate: programs.length ? new Date(Math.max(...programs.map((p) => p.stop))).toISOString() : new Date().toISOString(),
    });
  });
  // 单节目详情：标准 Emby /LiveTv/Programs/{programId}。客户端点节目看简介会请求。
  if (/^\/LiveTv\/Programs\/[^/]+$/.test(path)) {
    const progId = decodeURIComponent(path.slice("/LiveTv/Programs/".length));
    return edgeJson(request, ctx, user.id, 60, async () => {
      const { loadLivePrograms, loadLiveChannels } = await import("./api/web/livetv");
      const { programDto, normChId } = await import("./emby/livetv");
      const programs = await loadLivePrograms(env);
      const channels = await loadLiveChannels(env);
      // id 格式 epg_{channelId}_{start}_{idx}：用前缀匹配重建，避免解析歧义。
      // 依次尝试：完整 id、epg_{channel}_{start} 前缀（start 数字比较）。
      const prefix = progId.replace(/^epg_/, "").replace(/_\d+$/, ""); // channel_start
      const sep = prefix.lastIndexOf("_");
      const channel = prefix.slice(0, sep);
      const start = Number(prefix.slice(sep + 1));
      let p = programs.find((x) => x.channelId === channel && Number(x.start) === start);
      // 回退：通道名带横杠(CCTV-1 vs CCTV1)，用归一化匹配
      if (!p) {
        const norm = (v: string) => String(v).toLowerCase().replace(/[-\s]/g, "");
        p = programs.find((x) => norm(x.channelId) === norm(channel) && Number(x.start) === start);
      }
      if (!p) return json({ error: "not found" }, 404);
      const ch = channels.find((c) => c.id === p.channelId || c.name === p.channelId)
        || channels.find((c) => normChId(c.id) === normChId(p.channelId) || normChId(c.name) === normChId(p.channelId));
      const ci = ch ? channels.indexOf(ch) : 0;
      return json(programDto(p, ch, ch ? String(ci + 1) : "", 0, ci));
    });
  }
  if (path === "/LiveTv/Programs") return edgeJson(request, ctx, user.id, 60, async () => {
    const { loadLivePrograms, loadLiveChannels } = await import("./api/web/livetv");
    const u = new URL(request.url);
    const programs = await loadLivePrograms(env);
    const channels = await loadLiveChannels(env);
    const { normChId } = await import("./emby/livetv");
    // txt 源的频道 id 是 txt_N，EPG 的 channelId 是 CCTV10 —— 只按 id 匹配会全部落空
    // （表现为节目 ChannelId/ChannelName 显示成 EPG 的原始 id、ChannelNumber 为空）。
    // 同时按 id 和 name 建索引（name 归一化后匹配）。
    const byNorm = new Map<string, { ch: (typeof channels)[number]; num: string }>();
    channels.forEach((c, i) => {
      const v = { ch: c, num: String(i + 1) };
      byNorm.set(normChId(c.id), v);
      if (c.name) byNorm.set(normChId(c.name), v);
    });
    // 归一化匹配: EPG的CCTV-1 ↔ 频道的CCTV1；匹配不到再回退精确
    const matchChannel = (epgId: string) => byNorm.get(normChId(epgId)) || channels.find((c) => c.id === epgId);
    // 时间范围过滤（客户端节目指南按天请求）
    const minRaw = u.searchParams.get("MinStartDate") || u.searchParams.get("minStartDate") || "";
    const maxRaw = u.searchParams.get("MaxStartDate") || u.searchParams.get("maxStartDate") || "";
    const minS = minRaw ? Date.parse(minRaw) : 0;
    const maxS = maxRaw ? Date.parse(maxRaw) : 0;
    const isAiring = /true/i.test(u.searchParams.get("IsAiring") || u.searchParams.get("isAiring") || "");
    const now = Date.now();
    let list = programs.filter((p) => {
      if (minS && p.stop < minS) return false;
      if (maxS && p.start > maxS) return false;
      if (isAiring && !(p.start <= now && p.stop > now)) return false;
      return true;
    });
    const start = Math.max(0, Number(u.searchParams.get("StartIndex") || u.searchParams.get("startIndex")) || 0);
    const limit = Math.min(500, Number(u.searchParams.get("Limit") || u.searchParams.get("limit")) || 200);
    const page = list.slice(start, start + limit);
    const { programDto } = await import("./emby/livetv");
    const items = page.map((p, i) => {
      const m = matchChannel(p.channelId);
      const ch = m && 'ch' in m ? m.ch : m;
      const ci = ch ? channels.indexOf(ch) : 0;
      const num = m && 'num' in m ? m.num : (ch ? String(ci + 1) : "");
      return programDto(p, ch, num, i, ci);
    });
    return json({ Items: items, TotalRecordCount: list.length });
  });
  if (path === "/System/Configuration") {
    return edgeJson(request, ctx, 0, 3600, async () => json({
      EnableCaseSensitiveItemIds: false,
      DisableLiveTvChannelUserDataName: false,
      MetadataPath: "",
      MetadataNetworkPath: "",
      PreferredMetadataLanguage: "zh-CN",
      PreferredMetadataCountryCode: "CN",
      ServerName: "Rust-Em",
      SortRemoveWords: [],
      IsStartupWizardCompleted: true,
      DisplaySpecialsWithinSeasons: true,
      EnableFolderView: true,
      EnableGroupingMoviesIntoCollections: false,
      EnableGroupingShowsIntoCollections: false,
    }));
  }
  // 标准 Emby：ActivityLog/Entries 要求 elevation（RequiresElevation）
  if (path === "/System/ActivityLog/Entries") {
    if (user.is_admin !== 1) return json({ error: "Forbidden" }, 403);
    return edgeJson(request, ctx, 0, 3600, async () => json({ Items: [], TotalRecordCount: 0 }));
  }
  // MediaFolders 复用库视图（rust-em 同款）；VirtualFolders 是另一种结构
  if (path === "/Library/MediaFolders") return embyViews(env, String(user.id), user.is_admin === 1);
  if (path === "/ScheduledTasks/Running/RefreshLibrary") return new Response(null, { status: 204 });
  // Emby 官方 POST /Library/Refresh（客户端「扫描媒体库」按钮；Lux 同款路由）。
  // 之前只有 ScheduledTasks/Running/RefreshLibrary 且只回 204、不真的扫描 —— 客户端点了没反应。
  // 这里对齐 Lux：仅 admin 可触发（普通用户 403），真派发 Actions 的 scan.yml（增量），
  // 成功回 204（Emby 官方语义；Lux 回 202+JSON，204 对客户端更兼容），派发失败回 502。
  if (path === "/Library/Refresh" && method === "POST") {
    if (user.is_admin !== 1) return json({ error: "Forbidden" }, 403);
    const { dispatchWorkflow } = await import("./infra/github");
    const r = await dispatchWorkflow(env, { wf: "scan.yml", inputs: { full: "false" } });
    if (!r.ok) return json({ error: r.error || "trigger failed" }, 502);
    return new Response(null, { status: 204 });
  }
  if (path === "/Library/VirtualFolders") {
    // 安全修复：以前不分用户直接返回全部库 + 真实存储路径，
    // 普通用户也能看到自己无权访问的库。现在按 allowedLibs 过滤。
    const libs = await allowedLibs(env, user.id, user.is_admin);
    const rows = await env.DB.prepare("SELECT * FROM libraries ORDER BY id").all();
    return json(rows.results
      .filter((row: any) => libs === null || libs.includes(Number(row.id)))
      .map((row: any) => ({
        Name: row.name,
        Id: `lib_${row.id}`,
        Guid: `lib_${row.id}`,
        Path: `/media/lib_${row.id}`,
        CollectionType: row.type === "movies" ? "movies" : "tvshows",
        LibraryOptions: { PathInfos: [], EnablePhotos: true, EnableRealtimeMonitor: false, SaveLocalMetadata: true },
        ItemId: `lib_${row.id}`,
        PrimaryImageItemId: "",
        RefreshStatus: "Idle",
        Locations: [row.path],
      })));
  }
  // 标准 Emby：ScheduledTasks 要求 elevation
  if (path === "/ScheduledTasks") {
    if (user.is_admin !== 1) return json({ error: "Forbidden" }, 403);
    return json([{
    Name: "Scan Media Library", State: "Idle", Id: "RefreshLibrary",
    LastExecutionResult: {
      StartTimeUtc: "2024-01-01T00:00:00.0000000Z",
      EndTimeUtc: "2024-01-01T00:00:00.0000000Z",
      Status: "Completed", Error: "",
    },
    Triggers: [{ Type: "IntervalTrigger", IntervalTicks: 864000000000 }],
    Description: "Scans your media library for new and updated files.",
    Category: "Library", IsHidden: false, Key: "RefreshLibrary",
  }]); }
  if (path.startsWith("/Users/") && path.endsWith("/Views")) {
    // 与 rust-em effective_user 一致：管理员可查他人，但权限按【目标用户】算，
    // 不能用请求者的管理员身份（否则普通用户会看到全部媒体库）。
    const target = Number(segments[1]) || 0;
    if (target !== user.id && user.is_admin !== 1) return json({ error: "forbidden" }, 403);
    const t = target && target !== user.id
      ? await env.DB.prepare("SELECT id, is_admin FROM users WHERE id = ?1").bind(target).first<{ id: number; is_admin: number }>()
      : { id: user.id, is_admin: user.is_admin };
    if (!t) return json({ error: "not found" }, 404);
    return edgeJson(request, ctx, t.id, 60, () => embyViews(env, String(t.id), t.is_admin === 1));
  }
  if (path.startsWith("/Users/") && path.endsWith("/Items/Latest")) {
    // 首页「最近添加」是高频轮询（实测 3 天 135 次、每次 0.3~0.4s 的 D1 列表查询）。
    // 15 秒边缘缓存足够新：列表只按更新时间排序，不反映播放进度。
    return edgeJson(request, ctx, user.id, 15, () => embyLatest(env, new URL(request.url), user));
  }
  // 标准 Emby：/Items/Latest（无 UserId 前缀）全局最近添加，必须在 Items 详情路由之前。
  if (path === "/Items/Latest") {
    return edgeJson(request, ctx, user.id, 15, () => embyLatest(env, new URL(request.url), user));
  }
  if (path.startsWith("/Users/") && path.endsWith("/Items/Resume")) {
    const t = await resolveTargetUser(env, segments, user);
    if (t instanceof Response) return t;
    return embyResume(env, t.id, new URL(request.url), t.isAdmin);
  }
  if (path.startsWith("/Users/") && path.endsWith("/Items/NextUp")) {
    const t = await resolveTargetUser(env, segments, user);
    if (t instanceof Response) return t;
    return embyNextUp(env, t.id, new URL(request.url));
  }
  if (path.startsWith("/Users/") && path.endsWith("/Items/Root")) {
    const t = await resolveTargetUser(env, segments, user);
    if (t instanceof Response) return t;
    return embyUserRoot(env, t.id, t.isAdmin);
  }
  if (path.startsWith("/Users/") && (path.endsWith("/Suggestions") || path.endsWith("/Items/Suggestions"))) {
    return emptyResult();
  }
  if (path === "/Shows/NextUp") return embyNextUp(env, user.id, new URL(request.url));
  // 标准 Emby 新路径别名：/UserFavoriteItems/{id}、/UserPlayedItems/{id}（保留老路径兼容）
  if (segments[0] === "UserFavoriteItems" && segments.length === 2) return embyFavorite(env, user.id, segments[1], method === "POST");
  if (segments[0] === "UserPlayedItems" && segments.length === 2) return embyPlayed(env, user.id, segments[1], method === "POST");
  if (segments[0] === "UserItems" && segments.length === 3 && segments[2] === "UserData") {
    return json({ Played: false, PlayCount: 0, IsFavorite: false, PlaybackPositionTicks: 0, Key: segments[1], ItemId: segments[1] });
  }
  // 标准 Emby：/UserItems/Resume（无 uid 前缀），复用 embyResume
  if (path === "/UserItems/Resume") return embyResume(env, user.id, new URL(request.url), user.is_admin === 1);
  // 收藏：/Users/{uid}/FavoriteItems/{item_id}
  if (path.startsWith("/Users/") && segments.length === 4 && segments[2] === "FavoriteItems") {
    const t = await resolveTargetUser(env, segments, user);
    if (t instanceof Response) return t;
    return embyFavorite(env, t.id, segments[3], method === "POST");
  }
  // 已看：/Users/{uid}/PlayedItems/{item_id}
  if (path.startsWith("/Users/") && segments.length === 4 && segments[2] === "PlayedItems") {
    const t = await resolveTargetUser(env, segments, user);
    if (t instanceof Response) return t;
    return embyPlayed(env, t.id, segments[3], method === "POST");
  }
  // 隐藏续看：/Users/{uid}/Items/{item_id}/HideFromResume
  if (path.startsWith("/Users/") && segments.length === 5 && segments[2] === "Items" && segments[4] === "HideFromResume") {
    const t = await resolveTargetUser(env, segments, user);
    if (t instanceof Response) return t;
    return embyHideFromResume(env, t.id, segments[3]);
  }
  if (path.startsWith("/Users/") && segments.length === 2) return embyUser(env, segments[1]);
  // /Users/{uid}/Items/{itemId}/LocalTrailers —— Emby 官方推荐客户端优先取本地预告片
  if (path.startsWith("/Users/") && segments.length === 5 && segments[2] === "Items" && segments[4] === "LocalTrailers") {
    return embyLocalTrailers(env, segments[3], new URL(request.url).origin);
  }
  // 预告片被客户端当成独立条目（id 形如 30702-trailer），必须在详情路由之前拦下
  if (path.startsWith("/Users/") && segments.length === 4 && segments[2] === "Items" && /-trailer$/i.test(segments[3])) {
    try {
      return await embyTrailerItem(env, segments[3], new URL(request.url).origin);
    } catch (e) {
      return json({ error: "trailer item failed", detail: String(e instanceof Error ? e.message : e).slice(0, 200) }, 500);
    }
  }
  // 直播TV view：客户端点进 CollectionType='livetv' 的库会请求 /Users/{uid}/Items/livetv，
  // 标准 Emby 应返回频道列表（BaseItemDtoQueryResult）。之前落到详情路由 404。
  if (path.startsWith("/Users/") && segments.length === 4 && segments[2] === "Items" && (segments[3] === "livetv" || segments[3] === (await import("./emby/livetv")).LIVETV_VIEW_ID)) {
    return edgeJson(request, ctx, user.id, 60, async () => {
      const items = await liveChannelItems(env, user.id);
      return json({ Items: items, TotalRecordCount: items.length });
    });
  }
  // /Users/{uid}/Items/{itemId} 详情（必须排在列表之前）
  if (path.startsWith("/Users/") && segments.length === 4 && segments[2] === "Items") {
    // 合集不是数字 id，走 itemDetail 会 Number() 成 NaN 直接 404 —— 客户端打开合集就报错
    if (segments[3].startsWith("boxset_")) {
      return embyBoxSetDetail(env, decodeURIComponent(segments[3]), user);
    }
    return embyItemDetail(env, segments[3], tokenFromRequest(request) || "", new URL(request.url).origin, user.id, user.is_admin === 1, request.headers.get("user-agent") || "");
  }
  // /Users/{uid}/Items -> 列表。必须严格限定 3 段：
  // 未知子路径（如 /Users/1/Items/14506/UserData）若落到这里会吐整个库（几百 KB）。
  if (path.startsWith("/Users/") && segments.length === 3 && segments[2] === "Items") {
    // 全局库查询(筛选面板反复请求,无ParentId)加缓存,避免并发D1限流→503。
    // 带ParentId/筛选/收藏的精确查询不缓存,保证数据实时。
    const u = new URL(request.url);
    if (!u.searchParams.get("ParentId") && !u.searchParams.get("Ids") && !u.searchParams.get("Filters")) {
      return edgeJson(request, ctx, user.id, 30, () => embyItems(env, u, user));
    }
    return embyItems(env, u, user);
  }
  // UserData 单独接口（部分客户端会调）
  if (path.startsWith("/Users/") && segments.length === 5 && segments[2] === "Items" && segments[4] === "UserData") {
    const t = await resolveTargetUser(env, segments, user);
    if (t instanceof Response) return t;
    const itemId = segments[3];
    const udId = t.id;
    if (method === "POST") {
      // 标准 Emby：POST UserDataDto 更新 IsFavorite/Played/PlaybackPositionTicks。
      // 复用 embyFavorite/embyPlayed（已支持 UUID + 权限）；只处理 body 明确出现的字段。
      let body: Record<string, unknown> = {};
      try { body = await request.clone().json() as Record<string, unknown>; } catch { /* 空body */ }
      if (typeof body.IsFavorite === "boolean") await embyFavorite(env, udId, itemId, body.IsFavorite);
      if (typeof body.Played === "boolean") await embyPlayed(env, udId, itemId, body.Played);
      if (body.PlaybackPositionTicks !== undefined && /^\d+$/.test(itemId)) {
        await env.DB.prepare(
          `INSERT INTO user_data (user_id,item_id,playback_position_ticks,last_played_date) VALUES (?1,?2,?3,?4)
           ON CONFLICT(user_id,item_id) DO UPDATE SET playback_position_ticks=excluded.playback_position_ticks`,
        ).bind(udId, itemId, Math.max(0, Number(body.PlaybackPositionTicks) || 0), new Date().toISOString()).run();
      }
    }
    const row = await env.DB.prepare(
      "SELECT play_count, is_favorite, playback_position_ticks, last_played_date FROM user_data WHERE user_id = ?1 AND item_id = ?2",
    ).bind(udId, itemId).first<{ play_count: number; is_favorite: number; playback_position_ticks: number; last_played_date: string | null }>();
    const played = Number(row?.play_count) > 0;
    return json({
      PlaybackPositionTicks: Number(row?.playback_position_ticks) || 0,
      PlayCount: Number(row?.play_count) || 0,
      IsFavorite: Number(row?.is_favorite) > 0,
      Played: played,
      PlayedPercentage: 0,
      LastPlayedDate: row?.last_played_date || null,
      Key: itemId,
      ItemId: itemId,
    });
  }

  // /Items/Root 必须是单个 CollectionFolder 对象（rust-em/标准 Emby 行为），
  // 不是影片列表——客户端用它判断层级，返回列表会导致首页变成平铺。
  if (path === "/Items/Root") {
    const n = await env.DB.prepare("SELECT COUNT(*) AS c FROM libraries").first<{ c: number }>();
    return json({
      Name: "root", Id: "root", ServerId: SERVER_ID,
      IsFolder: true, Type: "CollectionFolder", CollectionType: null, ParentId: null,
      ChildCount: n?.c ?? 0, RecursiveItemCount: n?.c ?? 0,
      ImageTags: {}, BackdropImageTags: [], ImageBlurHashes: {}, ProviderIds: {},
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, PlayedPercentage: 0 },
    });
  }
  if (path === "/Items") {
    return embyItems(env, new URL(request.url), user);
  }
  // 客户端把本地预告片当独立条目（id 形如 30702-trailer）来请求，之前全是 404
  if (segments[0] === "Items" && segments.length === 3 && segments[2] === "PlaybackInfo"
      && /-trailer$/i.test(segments[1])) {
    return embyTrailerPlaybackInfo(env, segments[1], new URL(request.url).origin);
  }
  if (segments[0] === "Items" && segments.length === 2 && /-trailer$/i.test(segments[1])) {
    return embyTrailerItem(env, segments[1], new URL(request.url).origin);
  }

  // 直播频道 PlaybackInfo：标准 Emby 数字 id（900000+）。
  // MediaSource 直接给真实 m3u8 URL（Protocol=Http, Type=Default），客户端直连，不经 Worker。
  {
    const isChNum = /^900\d{3}$/.test(segments[1] || "");
    if (segments[0] === "Items" && segments.length === 3 && segments[2] === "PlaybackInfo" && isChNum) {
      const { loadLiveChannels } = await import("./api/web/livetv");
      const { channelByPublicId, channelPlaybackInfo } = await import("./emby/livetv");
      const channels = await loadLiveChannels(env);
      const found = channelByPublicId(channels, segments[1]);
      if (found) return json(channelPlaybackInfo(found.ch, found.index));
    }
  }
  if (segments[0] === "Items" && segments.length === 3 && segments[2] === "PlaybackInfo") {
    const token = tokenFromRequest(request) || "";
    const ua = request.headers.get("user-agent") || "";
    // MediaSourceId 可能在 query，也可能在 POST body（Emby 标准是 POST + JSON）。
    // 只读 query 会导致「客户端选了 cd2，播放还是 cd1」。
    let mediaSourceId = new URL(request.url).searchParams.get("MediaSourceId") || "";
    if (!mediaSourceId && request.method === "POST") {
      try {
        const body = await request.clone().json() as { MediaSourceId?: string };
        mediaSourceId = String(body?.MediaSourceId || "");
      } catch { /* 没有 body 或不是 JSON */ }
    }
    return embyPlaybackInfo(env, segments[1], token, new URL(request.url).origin, user.id, user.is_admin === 1, ctx, ua, mediaSourceId);
  }
  if (segments[0] === "Items" && segments.length === 3 && segments[2] === "Download") return embyDownload(request, env, segments[1], user.id, user.is_admin === 1);
  if (segments[0] === "Items" && segments.length === 3 && segments[2] === "LocalTrailers") return embyLocalTrailers(env, segments[1], new URL(request.url).origin);
  if (segments[0] === "Items" && segments.length === 3 && segments[2] === "ExternalUrls") return embyExternalUrls(env, segments[1]);
  if (segments[0] === "Items" && segments.length === 3 && segments[2] === "RemoteImages") return embyRemoteImages(env, segments[1]);
  // 标准 Emby：/Items/{id}/ExternalIdInfos 外部ID信息（刮削/元数据客户端用）
  if (segments[0] === "Items" && segments.length === 3 && segments[2] === "ExternalIdInfos") {
    const row = await env.DB.prepare("SELECT tmdb_id, imdb_id FROM items WHERE id = ?1").bind(Number(segments[1])).first<{ tmdb_id: string; imdb_id: string }>();
    const infos: { ProviderName: string; ProviderId: string; Url: string }[] = [];
    if (row?.imdb_id) infos.push({ ProviderName: "Imdb", ProviderId: row.imdb_id, Url: `https://www.imdb.com/title/${row.imdb_id}` });
    if (row?.tmdb_id) infos.push({ ProviderName: "Tmdb", ProviderId: row.tmdb_id, Url: `https://www.themoviedb.org/movie/${row.tmdb_id}` });
    return json(infos);
  }
  // 标准 Emby：/Items/{id}/File 取原始文件 —— 复用 Download（302 到网盘/流）
  if (segments[0] === "Items" && segments.length === 3 && segments[2] === "File") return embyDownload(request, env, segments[1], user.id, user.is_admin === 1);
  // 标准 Emby：/MediaSegments/{itemId} 跳过片头/片尾（我们无分段数据，返回空 SegmentList）
  if (segments[0] === "MediaSegments" && segments.length === 2) return json({ Items: [], TotalRecordCount: 0, StartIndex: 0 });
  // 演员：/Persons[/{id}[/Items|/Images/{type}]]
  if (segments[0] === "Persons") {
    if (segments.length >= 3 && segments[2] === "Items") return embyPersonItems(env, segments[1], new URL(request.url), user.id, user.is_admin === 1);
    if (segments.length >= 2) return embyPerson(env, segments[1], user.id);
    return embyPersons(env, new URL(request.url), user.id);
  }
  if (segments[0] === "Studios" && segments.length >= 2) return emptyResult();
  if (segments[0] === "api" && segments[1] === "danmu") return emptyResult();
  // 合集：/Items/boxset_xxx 与 /BoxSets/xxx（之前这两个路由整段丢了，客户端点合集直接 404）
  if (segments[0] === "Items" && segments.length === 2 && segments[1].startsWith("boxset_")) {
    return embyBoxSetDetail(env, decodeURIComponent(segments[1]), user);
  }
  if (segments[0] === "BoxSets" && segments.length >= 2 && !(segments.length >= 4 && segments[2] === "Images")) {
    return embyBoxSetDetail(env, decodeURIComponent(segments[1]), user);
  }
  // 删除条目（admin）：标准 DELETE /Items/{id} + Yamby DELETE /Items/{id}/Delete。
  // 必须在 embyItemDetail（同为 length===2）之前按 method 拦截，否则被详情路由吃掉。
  if (method === "DELETE" && segments[0] === "Items" &&
      (segments.length === 2 || (segments.length === 3 && segments[2] === "Delete"))) {
    return embyDeleteItem(request, env, segments[1], user);
  }
  // Emby 官方客户端批量删除：POST /Items/Delete?Ids=1,2,3（id 在 query，不在路径）。
  // 这是 Emby Swagger 的 DeleteItems 端点，Hills 等官方客户端实际使用的就是它。
  if (method === "POST" && segments[0] === "Items" && segments.length === 2 && segments[1] === "Delete") {
    return embyDeleteItems(env, user, new URL(request.url).searchParams.get("Ids") || "");
  }
  // 演员条目：客户端点演员作品走 /Items/person_<name>（不是 /Persons/<id>/Items），
  // 之前落到 embyItemDetail 里 Number()=NaN → 404。转发到 embyPersonItems。
  if (segments[0] === "Items" && segments.length === 2 && segments[1].startsWith("person_")) {
    return embyPersonItems(env, segments[1], new URL(request.url), user.id, user.is_admin === 1);
  }
  // 标准 Emby：GET /Genres/{genreName} 返回虚拟条目详情（含封面）。
  if (segments[0] === "Genres" && segments.length === 2) {
    let nm = segments[1];
    try { nm = decodeURIComponent(nm); } catch { /* keep */ }
    // UUID 格式的 id 直接用；旧格式(genre_名字/名字)才编码成 UUID。
    const id = /^[0-9a-f]{8}-/.test(nm) ? nm
      : facetIdOf(nm.startsWith("genre_") ? nm : "genre_" + nm);
    return embyItemDetail(env, id, tokenFromRequest(request) || "", new URL(request.url).origin, user.id, user.is_admin === 1, request.headers.get("user-agent") || "");
  }
  if (segments[0] === "Items" && segments.length === 2) return embyItemDetail(env, segments[1], tokenFromRequest(request) || "", new URL(request.url).origin, user.id, user.is_admin === 1, request.headers.get("user-agent") || "");
  // 客户端探测型子接口：返回空，避免 404 卡住客户端（Ancestors/Similar 单独实现）
  if (segments[0] === "Items" && segments.length >= 3) {
    const sub = segments[2];
    if (sub === "Thumbnails") return json([]);  // 标准 Emby 返回空数组
    if (["ThumbnailSet", "LocalTrailers", "SpecialFeatures", "ThemeMedia", "Refresh"].includes(sub)) return emptyResult();
    if (sub === "Similar") return embySimilar(env, segments[1], new URL(request.url), user);
    if (sub === "Ancestors") return embyAncestorsFull(env, segments[1]);
  }
  if ((segments[0] === "Shows" || segments[0] === "Movies") && segments.length >= 3 && segments[2] === "Similar") return embySimilar(env, segments[1], new URL(request.url), user);
  if (segments[0] === "Shows" && segments.length >= 3 && segments[2] === "Intros") return emptyResult();

  if (segments[0] === "Shows" && segments[2] === "Seasons") {
    return edgeJson(request, ctx, user.id, 120, () => embySeasons(env, segments[1], user.id, user.is_admin === 1));
  }
  if (segments[0] === "Shows" && segments[2] === "Episodes") {
    return edgeJson(request, ctx, user.id, 120, () => embyEpisodes(env, segments[1], new URL(request.url), user.id, user.is_admin === 1));
  }



  // 直播频道播放：标准 Emby 数字 id（900000+）。保留 302 兼容（PlaybackInfo 已直接给真实 URL）。
  {
    const liveStreamFiles = segments[0] === "LiveTv" && segments[1] === "LiveStreamFiles" && segments.length >= 3;
    const videoStream = (segments[0] === "Videos" || segments[0] === "videos") && segments.length >= 3;
    if (liveStreamFiles || videoStream) {
      const liveId = decodeURIComponent(liveStreamFiles ? segments[2] : segments[1]);
      if (/^900\d{3}$/.test(liveId) || liveId.startsWith("ch_") || liveStreamFiles) {
        const { loadLiveChannels } = await import("./api/web/livetv");
        const { channelByPublicId } = await import("./emby/livetv");
        const channels = await loadLiveChannels(env);
        const found = channelByPublicId(channels, liveId);
        const ch = found ? found.ch : channels.find((c) => c.id === liveId);
        if (ch?.url) return new Response(null, { status: 302, headers: { Location: ch.url, "Cache-Control": "no-store" } });
      }
    }
  }
  if ((segments[0] === "Videos" || segments[0] === "videos") && segments.length >= 3) {
    const action = segments[2];
    const direct = action === "stream" || action === "original.mp4" || action === "original.strm"
      || action.startsWith("stream.") || action.startsWith("original.");
    const withSource = segments.length >= 4 && (segments[3] === "stream" || segments[3].startsWith("stream."));
    if (direct || withSource) return embyStream(request, env, segments[1], ctx, user.id, user.is_admin === 1);
  }

  return json({ error: "not found" }, 404);
}

async function handleWeb(request: Request, env: Env, segments: string[]): Promise<Response> {
  const method = request.method;
  const path = `/${segments.join("/")}`;
  if (path === "/api/login" && method === "POST") return webLogin(request, env);
  // 公开的 gfriends 头像预览代理（候选图来自 raw.githubusercontent.com，浏览器可能访问不了）
  if (path === "/api/gfriend-preview" && method === "GET") return webGfriendPreview(request, new URL(request.url));
  if (path === "/api/drive/openlist/browse") return webOpenListBrowse(request, env, new URL(request.url));
  // 旧路径保留兼容（前端已切到新路径）
  if (path === "/api/alist/browse") return webOpenListBrowse(request, env, new URL(request.url));
  if (path === "/api/115/browse") return webV115Browse(request, env, new URL(request.url));
  if (path === "/api/115/apps") return webV115Apps(request, env);
  if (path === "/api/115/status") return webV115Status(request, env);
  if (path === "/api/115/auth/start" && method === "POST") return webV115AuthStart(request, env);
  if (path === "/api/115/auth/poll") return webV115AuthPoll(request, env);
  if (path === "/api/115/auth/clear" && method === "POST") return webV115Clear(request, env);
  if (path === "/api/115/refresh" && method === "POST") return webV115Refresh(request, env);
  // bili-sync-up 通知接收：收到通知 → 只触发 139 增量同步（不跑 115）
  if (path === "/api/notify/mobile139" && method === "POST") return webNotify139(request, env);
  // 通知 token：面板显示 / 重新生成（管理员）
  if (path === "/api/notify/token" && (method === "GET" || method === "POST")) return webNotify139Token(request, env);
  // 直播 M3U 配置（管理员）：GET 读地址/频道数；POST 保存并拉取解析
  if (path === "/api/livetv/m3u" && (method === "GET" || method === "POST")) return webLiveTvM3u(request, env);
  if (path === "/api/115/raw") return webV115Raw(request, env);
  if (path === "/api/playlog") return webPlayLog(request, env);
  if (path === "/api/playcheck") return webPlayCheck(request, env);
  if (path === "/api/config") return webConfig(request, env);
  if (path === "/api/drive/accounts") return webDriveAccounts(request, env);
  if (path === "/api/sync-dirs" && method === "GET") return webSyncDirs(request, env);
  if (path === "/api/sync-dirs" && method === "POST") return webSyncDirsSave(request, env);
  if (path === "/api/actors" && method === "GET") return webActors(request, env, new URL(request.url));
  if (path === "/api/actor" && method === "GET") return webActorDetail(request, env, new URL(request.url));
  if (path === "/api/actor/avatars" && method === "GET") return webActorAvatars(request, env, new URL(request.url));
  if (path === "/api/actor/avatar" && method === "POST") return webActorSetAvatar(request, env);
  if (path === "/api/actors/refresh" && method === "POST") return webActorsRefresh(request, env);
  if (path === "/api/user/password" && method === "POST") return webChangePassword(request, env);
  // 多用户管理
  if (path === "/api/users" && method === "GET") return webListUsers(request, env);
  if (path === "/api/users" && method === "POST") return webCreateUser(request, env);
  if (path.startsWith("/api/users/") && path.endsWith("/edit") && method === "POST") {
    const uid = Number(segments[2]);
    if (Number.isFinite(uid)) return webEditUser(request, env, uid);
  }
  if (segments[0] === "api" && segments[1] === "users" && segments[2] && segments[3] === "libraries" && method === "POST") {
    return webSetUserLibraries(request, env, Number(segments[2]));
  }
  if (segments[0] === "api" && segments[1] === "users" && segments[2] && method === "DELETE") {
    return webDeleteUser(request, env, Number(segments[2]));
  }
  if (path === "/api/repo/list") return webRepoList(request, env);
  if (path === "/api/media") return webMedia(request, env);
  // 媒体库根目录（仓库根 / OneDrive）+ 目录浏览
  if (path === "/api/library-root" && method === "GET") return libraryRootGet(request, env);
  if (path === "/api/library-root" && method === "POST") return libraryRootSave(request, env);
  if (path === "/api/library-root/browse" && method === "GET") return libraryRootBrowse(request, env);
  if (path === "/api/library-root/mkdir" && method === "POST") return libraryRootMkdir(request, env);
  if (path === "/api/onedrive/credentials" && method === "POST") return onedriveCredentials(request, env);
  if (path === "/api/onedrive/test" && method === "POST") return onedriveTest(request, env);
  if (path === "/api/history" && method === "GET") return webHistory(request, env);
  // ---- 刮削模块（独立子模块，与主功能零耦合）----
  if (path === "/api/scrape/config" && method === "GET") return scrapeGetConfig(request, env);
  if (path === "/api/scrape/config" && method === "POST") return scrapeSaveConfig(request, env);
  if (path === "/api/scrape/trigger" && method === "POST") return scrapeTrigger(request, env);
  if (path === "/api/scrape/runs" && method === "GET") return scrapeRuns(request, env);
  if (path === "/api/scrape/records" && method === "GET") return scrapeRecords(request, env);
  if (path === "/api/scrape/browse" && method === "GET") return scrapeBrowse(request, env);
  if (path === "/api/scrape/records/update" && method === "POST") return scrapeUpdateRecord(request, env);
  if (path === "/api/scrape/accounts" && method === "GET") return scrapeAccounts(request, env);
  if (path === "/api/libraries" && method === "GET") return webLibraries(request, env);
  if (path === "/api/libraries" && method === "POST") return webCreateLibrary(request, env);
  if (segments[0] === "api" && segments[1] === "libraries" && segments[2] && method === "PUT") {
    return webUpdateLibrary(request, env, Number(segments[2]));
  }
  if (segments[0] === "api" && segments[1] === "libraries" && segments[2] && method === "DELETE") {
    return webDeleteLibrary(request, env, Number(segments[2]));
  }
  // 扫描已移到 GitHub Actions；保留只读列表，禁用在线扫描/改库
  if (path === "/api/trigger" && method === "POST") return webTrigger(request, env);
  // 诊断日志：响应侧统一脱敏（token / Authorization / query 里的密码）
  if (path === "/api/auth-log") return redactLogResponse(await webAuthLog(request, env));
  if (path === "/api/gh-blob" && method === "POST") return webGhBlob(request, env);
  if (path === "/api/req-log") return redactLogResponse(await webReqLog(request, env));
  if (path === "/api/drive/139/auth") return webDrive139Auth(request, env);
  if (path === "/api/drive/139/refresh" && method === "POST") return webDrive139Refresh(request, env);
  if (path === "/api/drive/139/qr/start" && method === "POST") return webDrive139QrStart(request, env);
  if (path === "/api/drive/139/qr/poll") return webDrive139QrPoll(request, env);
  if (path === "/api/drive/139/debug") return webDrive139Debug(request, env);
  if (path === "/api/drive/139/browse") return webDrive139Browse(request, env, new URL(request.url));
  if (path === "/api/drive/openlist/accounts") return webOpenListAccounts(request, env);
  if (path === "/api/debug") return webDebug(request, env);
  if (path === "/api/items") return webItems(request, env);
  if (path === "/api/item-source" && method === "GET") return webItemSource(request, env);
  if (path === "/api/home") return webHome(request, env, new URL(request.url));
  return json({ error: "not found" }, 404);
}

export default {
  /** 定时任务：提前刷新 115 token（refresh_token 一次性，必须由 Worker 统一刷新） */
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      // 剩余 <30 分钟就提前刷新：配合 5 分钟一次的 cron，到期前至少有 6 次机会
      refreshDue115(env, 1800)
        .then((r) => console.log("[cron] 115 刷新：", JSON.stringify(r)))
        .catch((e) => console.log("[cron] 115 刷新失败：", e instanceof Error ? e.message : String(e))),
    );
    // 日志表裁剪：只在确实超过 2000 条时才发 DELETE。
    // cron 每 5 分钟一次（288 次/天），之前无条件发 2 条 DELETE → 576 条/天；
    // 先查 COUNT 再决定，未超限时 0 写入。
    // 再限频：COUNT(*) 是整表扫描（约 3173 行/次 × 288 次/天 ≈ 91 万行读/天），
    // 改为每天 UTC 03 点附近只跑一次，读行降到 ~6k/天。
    const pruneNow = new Date();
    if (pruneNow.getUTCHours() !== 3 || pruneNow.getUTCMinutes() >= 10) return;
    ctx.waitUntil((async () => {
      // 日志表按时间裁剪到 2000 条；刮削记录按 id 裁剪到 2000 条（无上限会长期累积）。
      for (const t of ["auth_log", "req_log"]) {
        try {
          const c = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>();
          if (Number(c?.n || 0) <= 2000) continue;
          await env.DB.prepare(
            `DELETE FROM ${t} WHERE ts < (SELECT ts FROM ${t} ORDER BY ts DESC LIMIT 1 OFFSET 2000)`,
          ).run();
        } catch { /* 表不存在或裁剪失败都不影响主任务 */ }
      }
      for (const t of ["scrape_records", "scrape_items"]) {
        try {
          const c = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>();
          if (Number(c?.n || 0) <= 2000) continue;
          await env.DB.prepare(
            `DELETE FROM ${t} WHERE id < (SELECT id FROM ${t} ORDER BY id DESC LIMIT 1 OFFSET 2000)`,
          ).run();
        } catch { /* 表不存在或裁剪失败都不影响主任务 */ }
      }
    })());
  },

  async fetch(rawRequest: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    // Emby 查询参数不区分大小写：入口统一归一成标准拼写（camelCase 客户端常发）
    // 参数归一化只针对 Emby 客户端（它们大小写不统一）。
    // /api/* 是我们自己的面板：那里的 type / limit 等**小写**参数会被 canon 表改名成
    // Type / Limit，导致面板读不到 —— 表现为「切剧集页仍返回电影」「limit 不生效」。
    const isApiPath = new URL(rawRequest.url).pathname.startsWith("/api/");
    const request = isApiPath ? rawRequest : normalizeEmbyRequest(rawRequest);
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);

    // D1 读复制（read replication）开启后，只有用 withSession() 执行的查询才会走就近副本。
    // 每个请求一个 session：同一请求里写后读保持顺序一致；不支持时原样走主库。
    try {
      const db = env.DB as unknown as { withSession?: () => unknown };
      if (typeof db.withSession === "function") {
        env = { ...env, DB: db.withSession() as unknown as Env["DB"] };
      }
    } catch { /* ignore */ }

    // 公开 M3U 订阅：把面板合并后的多源频道导出为标准 m3u，供其它播放器/服务器引用。
    // 路径：/livetv.m3u 或 /livetv.m3u8（免鉴权）。
    if (segments.length === 1 && /^livetv\.m3u8?$/i.test(segments[0])) {
      const { exportM3u } = await import("./api/web/livetv");
      return exportM3u(env, request);
    }

    // CORS 预检（浏览器类客户端如网易爆米花 Web 版会先发 OPTIONS，不能进鉴权）
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeadersFor(request, env) });
    }

    // 记录 emby 请求到 D1，供排查客户端兼容问题（只留最近 300 条）
    let response: Response;
    const isEmby = segments[0] === "emby" || ["115", "System", "Users", "Items", "Videos", "videos", "Shows", "Sessions", "Library", "UserFavoriteItems", "UserPlayedItems", "Genres", "Tags", "LiveTv"].includes(segments[0]);
    const logOn = isEmby && env.REQ_LOG === "1" && !!ctx;
    // 读 body（clone，不影响 dispatch）：POST/PUT 才读，脱敏在 logRequest 里做
    let bodyText = "";
    if (logOn && (request.method === "POST" || request.method === "PUT")) {
      try { bodyText = (await request.clone().text()).slice(0, 2000); } catch { /* ignore */ }
    }
    const startedAt = Date.now();
    try {
      response = await dispatch(request, env, segments, ctx);
    } catch (e) {
      if (logOn) ctx!.waitUntil(logRequest(env, request, 500, { body: bodyText, durationMs: Date.now() - startedAt }).catch(() => {}));
      throw e;
    }
    // 排查期：REQ_LOG=1 时把每个 emby 请求（含成功）都记一行，便于定位客户端卡在哪一步
    if (logOn) {
      ctx!.waitUntil(logRequest(env, request, response.status, { body: bodyText, durationMs: Date.now() - startedAt }).catch(() => {}));
    }
    // 给所有响应加 CORS 头（只回同源 / 白名单 Origin，见 corsHeadersFor）
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(corsHeadersFor(request, env))) headers.set(k, v);
    headers.set("X-Worker-Version", WORKER_VERSION);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};

async function dispatch(request: Request, env: Env, segments: string[], ctx?: ExecutionContext): Promise<Response> {
  if (segments[0] === "api") return handleWeb(request, env, segments);
  // 诊断/外部代理接口：会用服务器自己的网盘 token 和 DO 出口签名直链，
  // 之前完全没鉴权（匿名即可调），现在只允许带 CI token 的调用方（Actions）。
  if (segments[0] === "diag" || segments[0] === "javdb") {
    if (!await ciAuthorized(request, env)) return json({ error: "unauthorized" }, 401);
  }
  // JavDB 评分代理：Actions 的 IP 被 javdb 403，Worker 出口能过（详见 src/javdb.ts）
  // Durable Object 钉在亚太：Actions（美国）调用时出口仍在亚太，javdb / jav50 才不会被地区封锁
  const apacVia = async (url: string, headers?: Record<string, string>, method?: string, reqBody?: string) => {
    try {
      const id = env.FETCHER.idFromName("apac-fetch");
      const stub = env.FETCHER.get(id, { locationHint: "apac" });
      const r = await stub.fetch("https://do.local/fetch", {
        method: "POST",
        headers: { "X-CI-Token": String(env.CI_REFRESH_TOKEN || "") },
        body: JSON.stringify({ url, headers, method, body: reqBody }),
      });
      const j = (await r.json()) as { status?: number; text?: string };
      return { status: Number(j.status) || 0, text: String(j.text || "") };
    } catch (e) {
      return { status: 0, text: String(e) };
    }
  };
  // 诊断：看 javdb 搜索页在亚太 DO 出口下返回什么（评分解析出 0 时用它定位）
  if (segments[0] === "diag" && segments[1] === "javdb") {
    const q = new URL(request.url).searchParams.get("q") || "SSNI-658";
    const out = await apacVia(`https://javdb.com/search?f=all&q=${encodeURIComponent(q)}`, {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9",
      Referer: "https://javdb.com/",
    });
    const html = out.text || "";
    const m = html.match(/([\d.]+)\s*分[,，]\s*由\s*(\d+)\s*人/);
    return new Response(JSON.stringify({
      status: out.status, len: html.length, via: "do-apac",
      hasScore: !!m, score: m ? m[0] : null,
      title: (html.match(/<title>([^<]*)<\/title>/) || [])[1] || "",
      snippet: html.slice(0, 260),
    }), { headers: { "Content-Type": "application/json; charset=utf-8" } });
  }
  // 诊断：用亚太 DO 出口访问 avsubtitles，判断 CF 出口是否被 403（Actions 被封）
  if (segments[0] === "diag" && segments[1] === "avsubtitles") {
    const code = new URL(request.url).searchParams.get("code") || "ABP-001";
    const out = await apacVia(`https://www.avsubtitles.com/search_results.php?search=${encodeURIComponent(code)}`, {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: "https://www.avsubtitles.com/",
    });
    const html = out.text || "";
    return new Response(JSON.stringify({
      status: out.status, len: html.length, via: "do-apac",
      hasMovie: /\/movie\d+\//.test(html),
      title: (html.match(/<title>([^<]*)<\/title>/) || [])[1] || "",
      snippet: html.slice(0, 200),
    }), { headers: { "Content-Type": "application/json; charset=utf-8" } });
  }
  // 诊断：用亚太 DO 的出口去调 115 downurl，判断 590031 是不是机房 IP 造成
  if (segments[0] === "diag" && segments[1] === "115") {
    const pc = new URL(request.url).searchParams.get("pickcode") || "";
    const tok = await loadToken(env);
    const token = tok?.access_token || "";
    if (!token) return new Response(JSON.stringify({ error: "115 未授权（drive_accounts 里没有可用 token）" }), { headers: { "Content-Type": "application/json" } });
    const body = new URLSearchParams({ pick_code: pc }).toString();
    // ① 生产路径：EdgeOne 中继（115 封了 Cloudflare 出口，只有这条能签链）
    let relayResult: unknown = null;
    const relay = String(env.EDGEONE_RELAY || "").replace(/\/+$/, "");
    if (relay) {
      try {
        const r = await fetch(`${relay}/115`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ access_token: token, pick_code: pc, ua: "diag/1.0" }),
        });
        const j = await r.json() as { status?: number; body?: string };
        const inner = JSON.parse(String(j.body || "{}")) as { state?: boolean; code?: number; message?: string };
        relayResult = { relay_http: r.status, state: inner.state, code: inner.code, message: inner.message };
      } catch (e) {
        relayResult = { relay_error: String((e as Error).message || e).slice(0, 80) };
      }
    }
    // ② 对照：DO 直连（Cloudflare 出口，预期 590031）
    const viaDo = await apacVia("https://proapi.115.com/open/ufile/downurl", {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    }, "POST", body);
    let doResult: unknown = null;
    try { doResult = JSON.parse(viaDo.text).state !== undefined ? JSON.parse(viaDo.text) : viaDo.text.slice(0, 120); } catch { doResult = viaDo.text.slice(0, 120); }
    return new Response(JSON.stringify({ relay: relayResult, do_direct: { status: viaDo.status, body: doResult } }), { headers: { "Content-Type": "application/json" } });
  }
  if (segments[0] === "javdb") {
    return handleJavdb(request, segments, apacVia, env.EDGEONE_RELAY || "");
  }
  // 字幕代理：jav50 对 Actions 451、javzimu 对 Actions 是 CF 挑战，Worker 出口都能过
  if (segments[0] === "sub") {
    const u = new URL(request.url);
    const code = (u.searchParams.get("code") || "").trim();
    if (segments[1] === "jav50") return handleJav50Sub(code, u.searchParams.get("lang") || "zh-Hans", apacVia, env.EDGEONE_RELAY || "");
    if (segments[1] === "jav50work") return handleJav50Work(code, apacVia);
    if (segments[1] === "subtitlecat") return handleSubtitleCatSub(code);
    if (segments[1] === "javzimu") return handleJavzimuSub(code);
    return new Response("not found", { status: 404 });
  }
  if (segments[0] === "emby") return handleEmby(request, env, segments.slice(1), ctx);
  // 这份白名单必须覆盖 handleEmby 里所有根路径路由：之前漏了 Persons / Movies /
  // Trailer / Sync / Search / UserViews / Branding / web，导致 /Persons/x、
  // /Movies/{id}/Similar、/Trailer/{id}/stream、/web/index.html 在根路径全部 404
  // （只有加 /emby 前缀才通）。加新根路由时记得同步这里。
  if ([
    "115", "139", "System", "Users", "Items", "Videos", "videos", "Shows", "Sessions",
    "Genres", "Tags", "Years", "Studios", "OfficialRatings", "Library", "Auth",
    "DisplayPreferences", "ScheduledTasks", "Persons", "Movies", "Trailer", "Sync",
    "Search", "UserViews", "Branding", "web", "MediaSegments", "UserFavoriteItems",
    "UserPlayedItems", "UserItems",
  ].includes(segments[0])) {
    return handleEmby(request, env, segments, ctx);
  }
  // 静态资源不再走 Worker：不缓存靠 public/_headers（assets 原生支持），
  // 这里保持默认，避免把每个图片请求都拉进 Worker。
  return env.ASSETS.fetch(request);
}

async function logRequest(env: Env, request: Request, status: number, extra?: { body?: string; durationMs?: number }): Promise<string> {
  const url = new URL(request.url);
  // 用与鉴权完全相同的提取逻辑，才能看到客户端（如爆米花）用的认证方式
  const rawToken = tokenFromRequest(request) || "";
  const authHeader = request.headers.get("Authorization") || "";
  // 安全修复：以前把 token 前 20 位 + 原始 query（含 api_key / Pw）直接落库。
  // 现在只记「有没有 token / 有没有 Authorization 头」和打码后的 query，够排查即可。
  const token = rawToken ? redactSecret(rawToken, 4) : (authHeader ? "hdr" : "");
  // 客户端标识：X-Emby-Client 优先，回退 UA
  const client = String(request.headers.get("X-Emby-Client") || request.headers.get("User-Agent") || "").slice(0, 80);
  // POST body 脱敏：JSON 走 redactJsonValue，非 JSON 直接截断；敏感字段打码
  let body = "";
  if (extra?.body) {
    try {
      const j = JSON.parse(extra.body);
      body = JSON.stringify(redactJsonValue(j)).slice(0, 500);
    } catch { body = String(extra.body).slice(0, 300); }
  }
  try {
    await env.DB.prepare(
      "INSERT INTO req_log (ts, method, path, query, status, token, body, client, duration_ms) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)"
    ).bind(
      Math.floor(Date.now() / 1000), request.method, url.pathname,
      (redactQuery(url.search) + " |ua=" + String(request.headers.get("User-Agent") || "").slice(0, 70)).slice(0, 1200),
      status, token, body, client, extra?.durationMs ?? null,
    ).run();
    // 偶尔裁一次：只保留最近 2000 条，避免 req_log 无限增长拖慢 D1
    if (Math.random() < 0.02) {
      await env.DB.prepare(
        "DELETE FROM req_log WHERE ts < (SELECT ts FROM req_log ORDER BY ts DESC LIMIT 1 OFFSET 2000)",
      ).run().catch(() => {});
    }
    return "ok";
  } catch (e) {
    return "ERR:" + (e instanceof Error ? e.message : String(e));
  }
}
