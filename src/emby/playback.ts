



import { ensureSchema } from '../infra/schema';
import type { Env, ItemRow } from "../infra/types";
import { json, nowSec, SERVER_ID } from "../infra/util";
import { allowedLibs, itemAccessible } from "../infra/perms";
import { resolve139, directById as d139Direct } from "../drives/drive139";
import { resolveOpenList } from "../drives/driveopenlist";
import { getDirectUrl, loadToken as loadV115Token } from "../drives/v115";
import { accountFromPath } from "../drives/driveaccounts";

import { containerFromUrl, githubRaw, normalizeStreams, partStoredSource, pickDefault, shortHash, v115Ttl } from "./shared";


/** 从条目推断驱动（strm_url / strm_path 里带 115 / 139 / d/ 前缀） */
function driverOf(row: any): string {
  const raw = String((row && (row.strm_url || row.strm_path || row.path)) || "");
  if (/\/115\/|^115\//.test(raw)) return "115";
  if (/\/139\/|^139\//.test(raw)) return "139";
  if (/^\/d\//.test(raw)) return "openlist";
  return "";
}



/**
 * 139 直链带 response-content-disposition=attachment，
 * ExoPlayer/mpv/浏览器会当「下载」而不是「流」，表现为点播放没反应或直接下载。
 * 签名不包含该参数（实测改写后仍 206），统一改成 inline。
 */
function forceInline(u: string): string {
  // 实测：改写该参数会破坏 139 签名 → CDN 返回 403。
  // 所以这里不做改写，保持原样；如需 inline 只能换 139 的接口或走代理。
  return u;
}

function logCdn(env: Env, ctx: ExecutionContext | undefined, id: string, loc: string) {
  try {
    const host = new URL(loc).host.replace(/\..*$/, "");
    logPlay(env, ctx, id, host, "cdn302", 0);
  } catch { /* ignore */ }
}

/**
 * 115 直链的「按 pickcode + UA」缓存键。
 * 详情页解析、PlaybackInfo 解析、embyStream 三处都用它，保证一次播放只打一次 115 downurl。
 * 必须按 UA 隔离：115 直链签名严格绑定签链时的 UA（实测同 UA 200 / 换 UA 403）。
 */
export function v115LinkKey(pickcode: string, ua: string, acct = "default"): Request {
  // 多账号：pickcode 可能在不同 115 账号下重复（或同一 pickcode 属于不同账号），
  // 缓存键必须带账号，否则 A 账号签出的直链会被 B 账号的播放请求命中 → 403
  return new Request(`https://v115-play.internal/v4link/${encodeURIComponent(acct)}/${encodeURIComponent(pickcode)}/${shortHash(ua)}`);
}

export function playCacheKey(userId: number, id: string, part: number, ua = "", driver = ""): Request {
  // 只有 115 的直链签名绑 UA，必须按 UA 隔离缓存；
  // 139 / OpenList 的直链不绑 UA（实测三种 UA 均 206），共用缓存即可，
  // 否则每换一个播放器都要重新解析一次（2~8s，手机端会超时）。
  const needUa = driver === "115" || (!driver && ua);
  const tag = needUa ? shortHash(ua) : "shared";
  return new Request(`https://play-cache.internal/v6/u${userId}/${encodeURIComponent(id)}/${part}/${tag}`);
}

/**
 * 后台预解析直链：在详情/PlaybackInfo 返回时调用，用户点播放时缓存已就绪。
 * 用 ctx.waitUntil 异步执行，不阻塞当前响应。
 */
export function prefetchPlayback(
  row: ItemRow,
  env: Env,
  ctx: ExecutionContext | undefined,
  userId: number,
  partIdx = 0,
  clientUa = "",
): void {
  if (!ctx) return;
  try {
    const key = playCacheKey(userId, String(row.id), partIdx, clientUa, driverOf(row));
    const ua = PLAY_RESOLVE_UA;
    const task = (async () => {
      const cache = (caches as unknown as { default: Cache }).default;
      if (await cache.match(key)) return;   // 已有缓存就不重复解析
      let url = partIdx > 0 && row.parts
        ? (() => { try { const a = JSON.parse(row.parts); return Array.isArray(a) ? a[partIdx] : ""; } catch { return ""; } })()
        : "";
      if (!url) url = String(row.strm_url || "").replace(/&amp;/g, "&");
      if (!url) return;
      let resolved = "";
      const clientAgent = clientUa || PLAY_RESOLVE_UA;
      if (/\/(?:115\/url\/video139|139\/url\/video)/i.test(url)) {
        // 139：直链签名绑生成时的 UA，必须用客户端 UA 预热，否则客户端取流会 403
        let fid = "";
        try { fid = new URL(url).searchParams.get("fileId") || ""; } catch { /* ignore */ }
        if (fid) resolved = (await d139Direct(env, fid, clientAgent)) || "";
      } else if (/\/115\/url\/video/i.test(url)) {
        // 115：**不再预热**。详情页/PlaybackInfo 的 resolveClientDirectLink 已经把直链写进
        // v115LinkKey 缓存，这里再打一次 downurl 纯属浪费额度（一次播放 2~3 次 → 770004）
        return;
      } else if (isOpenlistDirectUrl(url, env)) {
        resolved = (await resolveOpenList(env, url, ua)) || "";
      }
      if (resolved) {
        // 必须留 120 秒安全边距：否则客户端命中缓存时签名只剩几秒，
        // 拿到直链去请求 CDN 时已过期 → 403 → 播放失败（Yamby 严格，首当其冲）
        const left = signatureTtl(resolved, PLAY_CACHE_DEFAULT_TTL);
        if (left > 180) {
          const ttl = Math.max(60, Math.min(left - 120, PLAY_CACHE_MAX_TTL));
          await cache.put(key, new Response(resolved, {
            headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${ttl}` },
          }));
        }
      }
    })().catch(() => {});
    // 必须把真正的任务交给 waitUntil：之前挂的是 Promise.resolve()（空任务），
    // Worker 在响应发出后就结束，预热根本没跑完 → 首次播放仍然要现场解析
    ctx.waitUntil(task);
  } catch { /* ignore */ }
}

/** 直链内存缓存（isolate 内），避免每次 PlaybackInfo 都重新解析 5 秒 */
export const directLinkCache = new Map<string, { url: string; exp: number }>();

/**
 * 解析出「客户端可以直接播的网盘 CDN 直链」。
 * 用户要求：客户端播放永远走 CDN 直链，不经过我们中转。
 * 115 直链签名绑定 UA，所以必须用客户端自己的 UA 生成。
 */
export async function resolveClientDirectLink(env: Env, row: ItemRow, clientUa: string, overrideSrc = ""): Promise<string> {
  const src = overrideSrc || String(row.strm_url || "");
  if (!src) return "";
  try {
    if (/\/115\/url\/video(?!139)/i.test(src)) {
      // 必须优先用**传进来的 src**（多分片时它是该片自己的 strm URL），
      // 再退回条目级 pick_code。反过来会导致 cd2/cd3/cd4 全部签成 cd1 的直链
      // （客户端里表现为「选了 cd2，播放的还是 cd1」）。
      let pc = "";
      try { pc = new URL(src).searchParams.get("pickcode") || ""; } catch { /* ignore */ }
      if (!pc) pc = row.pick_code || "";
      if (!pc) return "";
      // 多账号：优先用 strm URL 里的 acct 参数（同步时写入），
      // 老数据没有该参数时退回按 strm 路径前缀推断
      let acct = "default";
      try { acct = new URL(src).searchParams.get("acct") || accountFromPath(row.strm_path, "115") || "default"; }
      catch { acct = accountFromPath(row.strm_path, "115") || "default"; }
      const token = await loadV115Token(env, acct);
      if (!token) return "";
      const ua = clientUa || PLAY_RESOLVE_UA;
      const ck = `${pc}:${shortHash(ua)}`;
      const now = Date.now();
      const hitCached = directLinkCache.get(ck);
      if (hitCached && hitCached.exp > now) return hitCached.url;
      // 跨 isolate 读详情页/PlaybackInfo 写下的 115 直链缓存：否则每换一个 isolate
      // 详情页都要重新打一次 downurl（慢且耗额度）
      try {
        const cache = (caches as unknown as { default: Cache }).default;
        const hitEdge = await cache.match(v115LinkKey(pc, ua, acct));
        if (hitEdge) {
          const link = await hitEdge.text();
          if (link) {
            directLinkCache.set(ck, { url: link, exp: now + 240 * 1000 });
            return link;
          }
        }
      } catch { /* ignore */ }
      // 只用直连解析（中转生成的直链签名绑中转侧 IP，客户端用不了）
      const link = await getDirectUrl(token, pc, ua, env.EDGEONE_RELAY || "", { env }).catch(() => "") || "";
      if (link) {
        const ttl = Math.max(60, Math.min(v115Ttl(link) - 60, PLAY_CACHE_MAX_TTL));  // 跟签名有效期走（上限 45 分钟）
        directLinkCache.set(ck, { url: link, exp: now + ttl * 1000 });
        // 同时写边缘缓存：PlaybackInfo / embyStream 是不同请求（可能不同 isolate），
        // 只靠 isolate 内存会各自再解析一次 → 一次播放打 2~3 次 downurl → 额度烧穿 → 770004
        try {
          await (caches as unknown as { default: Cache }).default.put(
            v115LinkKey(pc, ua, acct),
            new Response(link, { headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${ttl}` } }),
          );
        } catch { /* 缓存失败不影响本次解析 */ }
        if (directLinkCache.size > 500) {
          for (const [k, v] of directLinkCache) if (v.exp <= now) directLinkCache.delete(k);
        }
      }
      return link;
    }
    if (isOpenlistDirectUrl(src, env)) {
      const ck = `al:${shortHash(src)}`;
      const now = Date.now();
      const hit = directLinkCache.get(ck);
      if (hit && hit.exp > now) return hit.url;
      const cache = (caches as unknown as { default: Cache }).default;
      const edgeKey = new Request(`https://play-cache.internal/direct-openlist/${shortHash(src)}`);
      try {
        const hitEdge = await cache.match(edgeKey);
        if (hitEdge) {
          const link = await hitEdge.text();
          if (link) {
            directLinkCache.set(ck, { url: link, exp: now + 240 * 1000 });
            return link;
          }
        }
      } catch { /* ignore */ }
      // 统一走网盘驱动（OpenList 多实例可配）
      const d = await resolveOpenList(env, src, clientUa);
      if (d) {
        const ttl = Math.max(60, Math.min(signatureTtl(d, PLAY_CACHE_DEFAULT_TTL) - 60, PLAY_CACHE_MAX_TTL));
        directLinkCache.set(ck, { url: d, exp: now + ttl * 1000 });
        try {
          await cache.put(edgeKey, new Response(d, {
            headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${ttl}` },
          }));
        } catch { /* ignore */ }
        return d;
      }
    }
    // 移动云盘 139：strm 里的路径。新结构 strm/139/<账号>/<同步目录>/...，
    // 去掉前缀后只保留同步目录部分（驱动层+账号层不作为网盘路径）。
    {
      const m = /yun\.139\.com|139cloud/i.test(src)
        || (row.strm_path && /^strm\/139\//i.test(row.strm_path))
        || (row.strm_path && /^strm\/移动\//i.test(row.strm_path)); // 兼容旧路径
      if (m) {
        let p = "";
        try { p = decodeURIComponent(new URL(src).pathname.replace(/^\/d?\/?/, "")); } catch { p = ""; }
        if (!p && row.strm_path) {
          p = String(row.strm_path)
            .replace(/^strm\/(?:139\/[^/]+\/|移动\/|139\/)/i, "") // 去 驱动/账号 或旧 移动 前缀
            .replace(/\.strm$/i, "");
        }
        const ck = `139:${shortHash(p)}`;
        const hit = directLinkCache.get(ck);
        if (hit && hit.exp > Date.now()) return hit.url;
        let acct139 = "default";
        try { acct139 = new URL(src).searchParams.get("acct") || accountFromPath(row.strm_path, "139") || "default"; }
        catch { acct139 = accountFromPath(row.strm_path, "139") || "default"; }
        const cache = (caches as unknown as { default: Cache }).default;
        const edgeKey = new Request(`https://play-cache.internal/direct139/${encodeURIComponent(acct139)}/${encodeURIComponent(p)}`);
        try {
          const hitEdge = await cache.match(edgeKey);
          if (hitEdge) {
            const link = await hitEdge.text();
            if (link) {
              directLinkCache.set(ck, { url: link, exp: Date.now() + 240 * 1000 });
              return link;
            }
          }
        } catch { /* ignore */ }
        const d = await resolve139(env, p, clientUa, acct139);
        if (d) {
          // 139 直链只有 5 分钟，缓存 4 分钟（内存 + Cache API 跨 isolate 共享）
          directLinkCache.set(ck, { url: d, exp: Date.now() + 240 * 1000 });
          try {
            await cache.put(edgeKey, new Response(d, {
              headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=240" },
            }));
          } catch { /* ignore */ }
          return d;
        }
      }
    }
  } catch { /* 解析失败就回落到自己的 stream 地址 */ }
  return "";
}

export async function fullMediaSource(row: ItemRow, env: Env, clientUa: string, token: string, _origin: string, playSessionId: string, partIdx = 0): Promise<Record<string, unknown>> {
  // 每个分片用自己的 mediainfo（扫描器存在 items.parts_media），没有才退回条目级。
  // 不这样处理的话，客户端里 cd1~cd4 的时长/大小/编码会完全一样。
  const per = partStoredSource(row, partIdx);
  const runTimeTicks = per.runtimeTicks || Math.max(0, row.runtime) * 10_000_000;
  const size = per.size || row.size || 0;
  const estBitrate = size > 0 && runTimeTicks > 0 ? Math.floor((size * 8) / (runTimeTicks / 10_000_000)) : 0;
  // 分片：parts[partIdx] 是这一段的 strm 相对路径，需要读它对应 URL（否则每段都指向第一段）
  let partStrmPath = "";
  let partsList: string[] = [];
  try {
    const arr = row.parts ? JSON.parse(String(row.parts)) : [];
    if (Array.isArray(arr)) partsList = arr.map(String);
  } catch { /* ignore */ }
  if (partIdx > 0 && partsList[partIdx]) partStrmPath = String(partsList[partIdx]);
  // 多分片时每个版本的名称要能区分（否则客户端里几个版本都显示同一个标题）
  const partLabel = (() => {
    if (partsList.length < 2) return "";
    const p = partsList[partIdx] || "";
    const stem = p.split("/").pop()?.replace(/\.strm$/i, "") || "";
    return stem || `第${partIdx + 1}段`;
  })();
  // 对齐 rust-em：MediaSource.Id 始终带 _cdN 后缀（含第一片 _cd0），
  // Yamby 要求这个格式，纯数字 ID 会被判为无效源 → source error。
  const msId = `${row.id}_cd${partIdx}`;
  // 用标准 Emby 的 DirectStreamUrl 格式 /Videos/{id}/original.mp4，
  // Yamby 等严格客户端只认这个路径，看到 /stream 会直接放弃播放。
  // 路由已支持 original.mp4（index.ts 的 direct 分支），行为与 /stream 一致（302）。
  // 对齐 rust-em：返回相对路径，让客户端自己补全 host 并按需加 api_key。
  // new URL(path, origin).toString() 会把相对路径变成完整 URL，Yamby 视为无效源 → source error。
  const streamUrl = `/Videos/${row.id}/original.mp4?MediaSourceId=${msId}&PlaySessionId=${playSessionId}&api_key=${encodeURIComponent(token)}`;
  // 优先用数据库里 mediainfo 生成的真实媒体流（对齐 rust-em：只补缺失字段，不覆盖）
  // 客户端播放地址：优先直接用网盘 CDN 直链（用户要求，不经中转）。
  // 解析可能要调 115 / OpenList，给 4 秒预算；超时就用我们自己的 stream 地址（它只做 302，不转发流量）。
  // 分片的源 URL：从 .strm 文件内容读（parts 里存的是 strm 路径）；读不到就退回条目自身的 strm_url
  let partUrl = "";
  if (partStrmPath) {
    try {
      const raw = await githubRaw(partStrmPath, env);
      if (raw) {
        const txt = await raw.text();
        partUrl = txt.split(/\r?\n/).map((x) => x.trim()).find((x) => /^https?:\/\//i.test(x)) || "";
      }
    } catch { /* ignore */ }
  }
  const directLink = await Promise.race([
    resolveClientDirectLink(env, row, clientUa, partUrl),
    new Promise<string>((r) => setTimeout(() => r(""), 10000)),
  ]).catch(() => "");
  // 没有 mediainfo 就是空数组，不编造编码/分辨率等假数据
  const mediaStreams = normalizeStreams(per.streams || row.media_streams, estBitrate, runTimeTicks);
  // LUX-879：字幕流的投递方式。客户端靠这几个键决定「内嵌走流内、外挂走 DeliveryUrl」
  for (const st of mediaStreams as Record<string, unknown>[]) {
    if (String(st.Type) !== "Subtitle") continue;
    const ext = st.IsExternal === true;
    st.DeliveryMethod = ext ? "External" : "Embed";
    st.SubtitleLocationType = ext ? "ExternalFile" : "InternalStream";
    st.IsExternalUrl = false;
    if (ext && st.DeliveryUrl == null) {
      // 标准 Emby 的 DeliveryUrl 带扩展名（Stream.srt）；部分客户端按它判断字幕格式，
      // 少了后缀会当成未知类型而不显示字幕菜单。我们的路由两种形式都支持。
      const extName = String(st.Codec || "srt").toLowerCase();
      st.DeliveryUrl = `/Videos/${row.id}/${msId}/Subtitles/${st.Index}/Stream.${extName === "subrip" ? "srt" : extName}`;
    }
  }
  // 关键：客户端（尤其 Yamby/爆米花）常忽略 DefaultSubtitleStreamIndex，
  // 而是按每个流的 IsDefault 决定默认音轨/字幕。把我们选中的默认流打上 IsDefault=true，
  // 否则源数据里全是 false 时客户端会选第一条字幕（英语 SDH）。
  const defAudio = pickDefault(mediaStreams, "Audio");
  let defSub = pickDefault(mediaStreams, "Subtitle");
  // 部分客户端（Yamby/爆米花）忽略 DefaultSubtitleStreamIndex 和 IsDefault，
  // 只取"字幕列表第一条"。把默认字幕（中文）移到字幕组最前，并把 IsDefault / 索引同步过去。
  const subStreams = mediaStreams.filter((s) => s.Type === "Subtitle").sort((a, b) => Number(a.Index) - Number(b.Index));
  const chosenSub = subStreams.find((s) => s.Index === defSub);
  if (chosenSub && subStreams.length > 1 && subStreams[0] !== chosenSub) {
    const first = subStreams[0];
    const tmp = first.Index;
    first.Index = chosenSub.Index;
    chosenSub.Index = tmp;
    defSub = Number(chosenSub.Index);   // 交换后默认字幕的 Index 变了
  }
  for (const st of mediaStreams) {
    if (st.Type === "Audio") st.IsDefault = st.Index === defAudio;
    else if (st.Type === "Subtitle") st.IsDefault = st.Index === defSub;
  }
  // 依用户要求：MediaSource.Path 显示 strm 的原文（文件里写的那条 URL），
  // 播放链路完全不动 —— DirectStreamUrl 还是原来的 directLink / streamUrl 逻辑。
  let sourcePath = (partUrl || String(row.strm_url || "")).replace(/&amp;/g, "&") || streamUrl;
  // strm 里的路径是 URL 编码的（%E7%A7%BB%E5%8A%A8...），客户端媒体信息页看不懂。
  // 只做字符串替换解码，用于【显示】；不经过 URL.toString()（它会把中文再编码回去）。
  // DirectStreamUrl 用的是独立的 streamUrl，完全不受这里影响。
  // 展示用：保留整条 strm 内容，只把百分号编码解开（播放地址在 DirectStreamUrl，不受影响）
  try { sourcePath = decodeURIComponent(sourcePath); } catch { /* 解码失败保持原样 */ }
  // 扫描时存下的完整 MediaSourceInfo 作为基底（DefaultAudioStreamIndex/Formats/
  // Supports* 等直接复用，不再现算），下面用播放相关的动态字段覆盖。
  let savedSource: Record<string, unknown> = per.source || {};
  if (!savedSource || Object.keys(savedSource).length === 0) {
    try {
      const p = row.media_source ? JSON.parse(String(row.media_source)) : null;
      if (p && typeof p === "object" && !Array.isArray(p)) savedSource = p as Record<string, unknown>;
    } catch { /* ignore */ }
  }
  return {
    ...savedSource,
    Id: msId,
    ItemId: String(row.id),
    PlaySessionId: playSessionId,
    // Yamby 等客户端会用 Path 做「source error」校验：必须是合法的可访问源。
    // 之前 Path 是 /139/url/video?... （相对 API，不带 api_key 请求返回 400），
    // 客户端判为无效源 → source error。改成与 DirectStreamUrl 一致的可播放地址。
    // Emby 对 .strm 的标准做法：媒体信息里显示 strm 的内容（里面的 URL），
    // 实际播放地址放 DirectStreamUrl。之前 Path 填的是解析后的直链/流地址，
    // 客户端媒体信息里就看不出 strm 写的是什么（还会看到 PlaySessionId）。
    Path: sourcePath,
    DirectStreamUrl: directLink || streamUrl,
    Protocol: "Http",
    Container: String((savedSource as Record<string, unknown>).Container || containerFromUrl(row.strm_url) || ""),
    Name: partLabel || row.title,
    Type: "Default",
    VideoType: "VideoFile",
    IsRemote: true,
    RunTimeTicks: runTimeTicks,
    // < 1KB 的都是 .strm 文件本身的大小，不是媒体大小，按未知处理
    Size: size >= 1024 ? size : 0,
    Bitrate: estBitrate,
    DefaultAudioStreamIndex: pickDefault(mediaStreams, "Audio"),
    DefaultSubtitleStreamIndex: defSub,
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsProbing: true,
    SupportsTranscoding: false,
    SupportsExternalStream: false,
    IsInfiniteStream: false,
    // Android 客户端用独立媒体请求栈，会丢掉 PlaybackInfo 时的鉴权头；
    // 标准 Emby 标志告诉它们把 api_key 追加到直链（对齐 Lux/rust-em）。
    AddApiKeyToDirectStreamUrl: true,
    ProbeEngine: "cf-native",
    RequiresOpening: false,
    RequiresClosing: false,
    RequiresLooping: false,
    // 标准 Emby MediaSourceInfo 必填/常用字段
    HasSegments: false,
    UseMostCompatibleTranscodingProfile: false,
    RequiredHttpHeaders: {},
    MediaAttachments: [],
    ReadAtNativeFramerate: false,
    IgnoreDts: false,
    IgnoreIndex: false,
    GenPtsInput: false,
    // Formats 必须是数组（Gson 声明 List<String>，字符串会抛 BEGIN_ARRAY 错误）。
    // 优先用扫描时 ffprobe 存的真实值（含容器 mkv 和全部编码），没有再现算。
    Formats: Array.isArray(savedSource.Formats) && (savedSource.Formats as unknown[]).length
      ? savedSource.Formats as string[]
      : [...new Set(
        [String(mediaStreams.find((x) => x.Type === "Video")?.Codec || ""), containerFromUrl(row.strm_url)]
          .filter(Boolean).map((x) => String(x)),
      )],
    // 恢复流信息：真正的 source error 根因是 DirectStreamUrl 缺 api_key（已修复），
    // 流信息本身符合标准，能让客户端跳过 probing 加快起播。
    MediaStreams: mediaStreams,
  };
}

export async function embyPlaybackInfo(env: Env, id: string, token: string, origin: string, userId = 1, isAdmin = false, ctx?: ExecutionContext, clientUa = "", mediaSourceId = ""): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return json({ error: "not found" }, 404);
  {
    const libs = await allowedLibs(env, userId, isAdmin);
    if (libs !== null && !libs.includes(Number(row.library_id))) {
      return json({ error: "not found" }, 404);
    }
  }
  const playSessionId = crypto.randomUUID();
  // 多分片：每个 part 一个 MediaSource（MediaSourceId 带 _cdN，stream 按后缀取分片）
  let partCount = 1;
  try {
    const p = row.parts ? JSON.parse(row.parts) : [];
    if (Array.isArray(p) && p.length > 1) partCount = p.length;
  } catch { /* ignore */ }
  const sources = await Promise.all(Array.from({ length: partCount }, (_, i) => fullMediaSource(row, env, clientUa, token, origin, playSessionId, i)));
  // 客户端在请求里带了 MediaSourceId（用户选了 cd2/cd3…）时，必须把**它**排到第一个：
  // Emby 客户端默认取 MediaSources[0]，顺序不动的话选了哪个都会播 cd1。
  {
    const wanted = String(mediaSourceId || "");
    const mm = wanted.match(/_cd(\d+)$/);
    const idx = mm ? Number(mm[1]) : -1;
    if (idx > 0 && idx < sources.length) {
      const picked = sources.splice(idx, 1)[0];
      sources.unshift(picked);
    }
  }
  // 后台预解析直链写入缓存：客户端收到 PlaybackInfo 后紧接着请求 stream，此时缓存多半已就绪。
  for (let i = 0; i < partCount; i++) prefetchPlayback(row, env, ctx, userId, i, clientUa);
  // 诊断：记录本次 PlaybackInfo 的客户端与关键播放声明，便于排查「拿到就不再播放」的客户端
  try {
    const ms0 = (sources[0] || {}) as Record<string, unknown>;
    const streams = (ms0.MediaStreams as unknown[]) || [];
    const tag = `pb:${String(ms0.Container || "-")}:${streams.length}:${ms0.SupportsDirectPlay ? "dp" : "nodp"}`;
    logPlay(env, ctx, id, String(clientUa || "").slice(0, 14) || "unknown", tag, 0);
  } catch { /* ignore */ }
  // Yamby 严格对齐 rust-em：删掉 rust-em 不返回的 4 个字段
  // （AddApiKeyToDirectStreamUrl / ItemId / ProbeEngine）。
  // Formats 保留：标准 Emby MediaSourceInfo 有该字段，扫描时已存真实容器+编码。
  // 实测我们的 PlaybackInfo 与 rust-em 逐字段 diff 后，唯一差异就是这几个多出的字段。
  for (const src of sources as Record<string, unknown>[]) {
    delete src.AddApiKeyToDirectStreamUrl;
    delete src.ItemId;
    delete src.ProbeEngine;
  }
  return json({ MediaSources: sources, PlaySessionId: playSessionId });
}

export async function resolvePlaybackUrl(url: string, userAgent: string, referer?: string | null): Promise<string | null> {
  if (!/^https?:\/\//i.test(url)) return url;
  const headers: Record<string, string> = {
    "User-Agent": userAgent,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,video/*;q=0.8,*/*;q=0.7",
  };
  headers.Referer = referer || url;
  const response = await fetch(url, {
    redirect: "manual",
    headers,
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("Location");
    return location ? new URL(location, url).toString() : null;
  }
  if (response.status === 200) {
    const contentType = response.headers.get("Content-Type") || "";
    if (!contentType.includes("text/html")) return url;
  }
  const body = await response.text();
  const href = body.match(/href="([^"]+)"/i);
  if (href) {
    try {
      return new URL(href[1].replace(/&amp;/g, "&"), url).toString();
    } catch {
      return null;
    }
  }
  const trimmed = body.trim().replace(/&amp;/g, "&");
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/** 下载：直接 302 到 strm 里的原始直链（对齐 rust-em emby_download） */
export async function embyDownload(_request: Request, env: Env, id: string, userId = 1, isAdmin = true): Promise<Response> {
  // 下载会 302 到真实 CDN 直链：必须校验库权限，否则普通用户凭自增 id 就能下载未授权库的文件
  if (!await itemAccessible(env, userId, isAdmin, id)) return new Response("forbidden", { status: 403 });
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return new Response("not found", { status: 404 });
  let url = (row.strm_url || "").replace(/&amp;/g, "&");
  if (!url && row.strm_path && /^public\/media\//i.test(row.strm_path)) {
    try {
      const raw = await githubRaw(row.strm_path, env);
      if (raw) {
        const text = await raw.text();
        url = text.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s)) || "";
      }
    } catch { /* ignore */ }
  }
  if (!url) return new Response("no url", { status: 404 });
  return new Response(null, { status: 302, headers: { Location: forceInline(url), "Cache-Control": "no-store" } });
}

/** 判断是否为 openlist 的 /d/ 播放链接 */
export function isOpenlistDirectUrl(url: string, _env: Env): boolean {
  try {
    const u = new URL(url);
    return u.pathname.startsWith("/d/");
  } catch { return false; }
}

/**
 * 把 openlist 的 /d/ 链接换成可公开访问的签名直链。
 * /d/ 不带认证会 500；/api/fs/get 返回的 raw_url 会 302 到 CDN 签名直链，
 * 该直链自带签名、客户端无需 openlist 登录即可播放。
 */
/** 解析网盘直链时使用的固定 UA（不用客户端 UA，避免被 OpenList / CDN 拒绝） */
// 统一兜底 UA：115 直链绑定签链时的 UA（实测同 UA 200 / 换 UA 403），
// 所以「签链」和「取流」必须用同一个字符串。整段 UA 必须是完整合法的浏览器 UA，
// 之前这里缺 "Gecko/20100101 Firefox" 之类的片段，用它签的链在 CDN 侧也可能被拒。
export const PLAY_RESOLVE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** 取本次请求用于签链的 UA：优先客户端 UA，没有就用统一兜底（三处共用，别再各写一份） */
export function resolveUa(request: Request): string {
  return (request.headers.get("User-Agent") || "").trim() || PLAY_RESOLVE_UA;
}

/** 播放直链缓存默认时长（秒）。115 等无标准过期字段的网盘用这个值：10 分钟 */
export const PLAY_CACHE_DEFAULT_TTL = 600;
/** 缓存时长上限，防止个别网盘给出超长有效期 */
export const PLAY_CACHE_MAX_TTL = 2700;   // 45 分钟（用户要求；115 签名有效期 120 分钟，下发时至少还剩 75 分钟）

/**
 * 从签名直链里推断剩余有效期（秒）。
 * - S3/EOS 风格：X-Amz-Date=20261127T083000Z & X-Amz-Expires=900
 * - 其他：返回 fallback（conservative）
 */
export function signatureTtl(url: string, fallback: number): number {
  try {
    const u = new URL(url);
    const exp = Number(u.searchParams.get("X-Amz-Expires") || 0);
    const dateStr = u.searchParams.get("X-Amz-Date") || "";
    if (exp > 0 && dateStr) {
      const m = dateStr.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
      if (m) {
        const signedAt = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;
        const left = signedAt + exp - nowSec();
        if (left > 0) return left;
      }
    }
    // 115 等其他网盘：URL 里没有标准过期字段，用保守值
    return fallback;
  } catch {
    return fallback;
  }
}

/**
 * 通用边缘缓存：只用于幂等的只读 GET 接口。
 * key 带 userId，避免 A 用户看到 B 的播放状态/权限范围。
 * CF 免费版没有 KV，caches.default 是唯一的选择，但它就在边缘，命中约 1ms。
 */

/**
 * 播放埋点：记录「走了哪条缓存路径 / 服务端内部耗时」，用于定位拖动卡顿。
 * 只记内部耗时（不含客户端网络），并自动只保留最近 300 条。
 */
function logPlay(
  env: Env, ctx: ExecutionContext | undefined, itemId: string, driver: string,
  path: string, ms: number, ok = true,
): void {
  const task = (async () => {
    // 默认不落库：每个播放请求（含拖动重新取链）会写 1 行 + 删 1 行 = 2 次 D1 写入，
    // 免费额度只有 10 万行/天，埋点表很容易把它吃光。需要排查时把 PLAY_LOG 设为 "1"。
    if (String(env.PLAY_LOG || "") !== "1") return;
    const run = () => env.DB.prepare(
      "INSERT INTO play_log (ts, item_id, driver, path, ms, ok) VALUES (?1,?2,?3,?4,?5,?6)",
    ).bind(nowSec(), String(itemId), driver, path, Math.round(ms), ok ? 1 : 0).run();
    try {
      await run();
    } catch {
      // 表不存在则统一建表后重试（src/schema.ts 是唯一来源）
      try {
        await ensureSchema(env);
        await run();
      } catch { return; }
    }
    // 裁剪改抽样（约 2%）：不再每次播放都额外删一次
    if (Math.random() < 0.02) {
      await env.DB.prepare(
        "DELETE FROM play_log WHERE id <= (SELECT MAX(id) - 300 FROM play_log)",
      ).run().catch(() => {});
    }
  })().catch(() => {});
  if (ctx) ctx.waitUntil(task);
}

/**
 * D1 持久直链缓存：Cache API 是「分机房」的，换机房就 miss，又要 2~4 秒解析。
 * play_cache 表正好可用：键 = 驱动 + 文件标识 + UA 哈希，值 = 直链 + 过期时间。
 * 读一次约 200~300ms，比重新解析（139 要两次外部请求）快一个数量级。
 */
async function d1PlayCacheGet(env: Env, key: string): Promise<string> {
  try {
    const row = await env.DB.prepare("SELECT url, expires FROM play_cache WHERE cache_key = ?1")
      .bind(key).first<{ url: string; expires: number }>();
    if (!row || !row.url) return "";
    // 留 120 秒边距，避免把快过期的直链发出去
    if (Number(row.expires) - 120 <= nowSec()) return "";
    return row.url;
  } catch { return ""; }
}

async function d1PlayCacheSet(env: Env, key: string, url: string, ttl: number, ctx?: ExecutionContext): Promise<void> {
  if (ttl < 180) return;   // 太短的没必要落库
  const expires = nowSec() + ttl;
  const task = env.DB.prepare(
    "INSERT INTO play_cache (cache_key, url, expires) VALUES (?1,?2,?3) " +
    "ON CONFLICT(cache_key) DO UPDATE SET url=?2, expires=?3",
  ).bind(key, url, expires).run().catch(() => {});
  if (ctx) ctx.waitUntil(task); else await task;
}

/**
 * 把驱动解析出的 302 直链同时写进 embyStream 的 playKey 缓存。
 * 不写的话：每次请求（含客户端拖动进度重新请求）都要先查 D1 + 权限，命中也要 ~1s。
 * TTL 取签名有效期与上限的较小值，避免缓存过期链接。
 */
async function sealPlayCache(
  res: Response, playKey: Request, cache: Cache, _ctx?: ExecutionContext, sharedKey?: Request,
): Promise<Response> {
  if (res.status !== 302) return res;
  const loc = res.headers.get("Location");
  if (!loc) return res;
  // 安全边距：签名剩余时间减去 120 秒再作 TTL。
  // 否则可能缓存一条还剩 10 秒的直链，客户端播到一半就 403，只能重新解析（表现为卡顿）。
  // 115 的直链用 `t=<unix 秒>` 表达有效期，signatureTtl 只认 S3 的 X-Amz-Expires
  // → 之前这里回退成 600，导致第三层缓存只有 8 分钟；改用 v115Ttl 能到约 2 小时
  const is115Link = /115cdn\.net|115\.com/i.test(loc);
  const left = is115Link ? v115Ttl(loc) : signatureTtl(loc, PLAY_CACHE_DEFAULT_TTL);
  if (left < 180) return res;   // 快过期了：这次照常返回，但不入缓存
  const ttl = Math.max(60, Math.min(left - 120, PLAY_CACHE_MAX_TTL));
  // 直接 await：包体只有一个 URL（几十字节），代价几毫秒；
  // 用 waitUntil 会留一个竞态——「刚起播就拖动进度」时缓存还没写完，又去重新解析
  try {
    await cache.put(
      playKey,
      new Response(loc, { headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${ttl}` } }),
    );
    // 非 115 的直链不绑 UA，额外写一份共享键，换播放器可直接命中
    if (sharedKey) {
      await cache.put(
        sharedKey,
        new Response(loc, { headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${ttl}` } }),
      ).catch(() => {});
    }
  } catch { /* 缓存不可用不影响播放 */ }
  return res;
}

export async function embyStream(request: Request, env: Env, id: string, ctx?: ExecutionContext, userId = 1, isAdmin = false): Promise<Response> {
  const url0 = new URL(request.url);
  const msid0 = url0.searchParams.get("MediaSourceId") || "";
  const cd0 = msid0.match(/_cd(\d+)$/);
  const part0 = cd0 ? Number(cd0[1]) : 0;
  const ua0 = request.headers.get("User-Agent") || "";
  const cache = (caches as unknown as { default: Cache }).default;
  // 缓存 key 带 userId：命中即返回，完全跳过 D1（省一次 ~250ms 往返）。
  // 代价：撤销某个用户的库授权后，其已缓存的直链最多还能用 TTL 时长（≤30 分钟）。
  const playKey = playCacheKey(userId, id, part0, ua0, "115");          // 115：按 UA 隔离
  const playKeyShared = playCacheKey(userId, id, part0, "", "openlist"); // 139/OpenList：共享
  const t0 = Date.now();
  try {
    const tCache = Date.now();
    const hit = (await cache.match(playKeyShared)) || (await cache.match(playKey));
    logPlay(env, ctx, id, "any", "cachelookup", Date.now() - tCache);
    if (hit) {
      const cachedUrl = await hit.text();
      // 命中也要校验签名剩余：不足 120 秒就当未命中，走重新解析，绝不吐过期直链。
      // 115 直链的过期写在 `t=<unix 秒>`（不是 X-Amz-Expires），
      // 之前只认 X-Amz-Expires → 115 恒回退 999 → 剩几十秒的直链仍被吐出，客户端拖动就 403。
      const cachedIs115 = cachedUrl && /115cdn\.net|115\.com/i.test(cachedUrl);
      const cachedLeft = !cachedUrl ? 0
        : cachedIs115 ? v115Ttl(cachedUrl)
        : /X-Amz-Expires=/i.test(cachedUrl) ? signatureTtl(cachedUrl, 0) : 999;
      if (cachedUrl && cachedLeft > 120) {
        logPlay(env, ctx, id, "any", "edge", Date.now() - t0);
        return new Response(null, {
          status: 302,
          headers: { Location: forceInline(cachedUrl), "Cache-Control": "private, max-age=300", "X-Play-Cache": "hit" },
        });
      }
      // 过期缓存：删掉，继续走解析
      await cache.delete(playKeyShared).catch(() => {});
      await cache.delete(playKey).catch(() => {});
    }
  } catch { /* 缓存不可用时继续走正常流程 */ }

  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (row) {
    const libs = await allowedLibs(env, userId, isAdmin);
    if (libs !== null && !libs.includes(Number(row.library_id))) {
      return new Response("forbidden", { status: 403 });
    }
  }
  // 分片索引：MediaSourceId 形如 {id}_cd2
  const msid = new URL(request.url).searchParams.get("MediaSourceId") || "";
  const cdMatch = msid.match(/_cd(\d+)$/);
  const partIdx = cdMatch ? Number(cdMatch[1]) : 0;
  if (!row) return new Response("not found", { status: 404 });
  let url = "";
  try {
    const partsArr = row.parts ? JSON.parse(row.parts) : [];
    if (Array.isArray(partsArr) && partsArr.length > 1 && partIdx > 0 && partsArr[partIdx]) {
      const rawStrm = await githubRaw(partsArr[partIdx], env);
      if (rawStrm) {
        const txt = await rawStrm.text();
        url = txt.split(/\r?\n/).map((x) => x.trim()).find((x) => /^https?:\/\//i.test(x)) || "";
      }
    }
  } catch { /* ignore */ }
  if (!url) url = (row.strm_url || "").replace(/&amp;/g, "&");
  if (!url && row.strm_path && /^public\/media\//i.test(row.strm_path)) {
    // 兜底：D1 没存到直链时，从 GitHub raw 读取仓库里的 .strm 文本
    try {
      const raw = await githubRaw(row.strm_path, env);
      if (raw) {
        const content = await raw.text();
        url = content.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s)) || "";
      }
    } catch { /* ignore */ }
  }
  if (!url) return new Response("no url", { status: 404 });

  // openlist /d/ 链接：一律解析成【网盘真实直链】再 302 给客户端，并缓存签名地址
  if (isOpenlistDirectUrl(url, env)) {
    const ua = ua0;
    // 未命中（上面已查过边缘缓存）：当场解析成真实直链（走网盘驱动）
    const resolved = await resolveOpenList(env, url, ua);
    if (resolved) {
      // 缓存时长取「签名有效期 - 60 秒」，并封顶 MAX_TTL，避免缓存过期链接
      const ttl = Math.max(60, Math.min(signatureTtl(resolved, PLAY_CACHE_DEFAULT_TTL), PLAY_CACHE_MAX_TTL));
      try {
        const put = cache.put(
          playKey,
          new Response(resolved, {
            headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${ttl}` },
          }),
        );
        if (ctx) ctx.waitUntil(put.catch(() => {}));
        else await put.catch(() => {});
      } catch { /* ignore */ }
      logCdn(env, ctx, id, resolved);
      return new Response(null, {
        status: 302,
        headers: { Location: forceInline(resolved), "Cache-Control": "private, max-age=300", "X-Play-Cache": "miss" },
      });
    }

    // 3) 解析失败：直接报错（不再回退 openlist /d/，避免客户端拿到需要二次签名的链接）
    return new Response("playback url resolve failed", { status: 502 });
  }


  // ⚠️ 139 必须排在 115 之前：/115/url/video139 也含子串 "/115/url/video"，
  // 顺序反了会把移动云盘的条目丢进 115 解析分支
  // （症状：115 pickcode missing / 115 resolve failed，客户端一播就失败）
  if (/\/(?:115\/url\/video139|139\/url\/video)/i.test(url)) {
    let fid = "";
    try { fid = new URL(url).searchParams.get("fileId") || ""; } catch { /* ignore */ }
    if (fid) {
      // 1) 先查 D1 持久缓存（跨机房有效）——Cache API 只在同机房命中
      const d1key = `139:${fid}:${shortHash(ua0)}`;
      const cached = await d1PlayCacheGet(env, d1key);
      if (cached) {
        logPlay(env, ctx, id, "139", "d1", Date.now() - t0);
        return await sealPlayCache(
          new Response(null, { status: 302, headers: { Location: forceInline(cached), "X-139-Cache": "d1" } }),
          playKey, cache, ctx,
        );
      }
      // 2) 未命中：现场解析，成功后写回 D1
      const res139 = await embyVideo139(new Request(url, { method: "GET", headers: request.headers }), env, ctx);
      logPlay(env, ctx, id, "139", res139.status === 302 ? "resolve" : "fail", Date.now() - t0);
      const loc = res139.headers.get("Location");
      if (res139.status === 302 && loc) {
        await d1PlayCacheSet(env, d1key, loc, signatureTtl(loc, PLAY_CACHE_DEFAULT_TTL));   // 同步写入，确保跨机房立即可用
      }
      return await sealPlayCache(res139, playKey, cache, ctx);
    }
    // 没有 fileId 的兜底：直接委托（自带边缘缓存）
    return await sealPlayCache(
      await embyVideo139(new Request(url, { method: "GET", headers: request.headers }), env, ctx),
      playKey, cache, ctx,
    );
  }

  // 本服务的 115 播放接口（OAuth）：复用 embyV115Video（含 pickcode+UA 边缘缓存），
  // 避免这里再维护第二份解析逻辑（139 就是因为两份实现漂移而播不了）
  if (/\/115\/url\/video/i.test(url)) {
    let pc = "";
    try { pc = new URL(url).searchParams.get("pickcode") || ""; } catch { /* ignore */ }
    if (!pc && row.pick_code) pc = row.pick_code;
    if (!pc) return new Response("115 pickcode missing", { status: 404 });
    const u115 = new URL(url);
    u115.searchParams.set("pickcode", pc);
    // 先查 D1 持久缓存（跨机房），再考虑现场解析
    const d1key115 = `115:${pc}:${shortHash(ua0)}`;
    const cached115 = await d1PlayCacheGet(env, d1key115);
    if (cached115) {
      logPlay(env, ctx, id, "115", "d1", Date.now() - t0);
      return await sealPlayCache(
        new Response(null, { status: 302, headers: { Location: forceInline(cached115), "X-115-Cache": "d1" } }),
        playKey, cache, ctx,
      );
    }
    const res115 = await embyV115Video(new Request(u115.toString(), { method: "GET", headers: request.headers }), env, ctx);
    logPlay(env, ctx, id, "115", res115.status === 302 ? "resolve" : "fail", Date.now() - t0);
    const loc115 = res115.headers.get("Location");
    if (res115.status === 302 && loc115) {
      await d1PlayCacheSet(env, d1key115, loc115, v115Ttl(loc115));
    }
    return await sealPlayCache(res115, playKey, cache, ctx);
  }

  // 其它链接：跟随一次跳转拿真实直链；视频流不经过 Worker
  const target = await resolvePlaybackUrl(
    url,
    request.headers.get("User-Agent") || PLAY_RESOLVE_UA,
    request.headers.get("Referer"),
  );
  if (!target) return new Response("resolve failed", { status: 502 });
  return new Response(null, {
    status: 302,
    headers: { Location: target, "Cache-Control": "no-store" },
  });
}

export async function embySubtitle(env: Env, id: string, index: string, sourceId = "", userId = 1, isAdmin = true, format = ""): Promise<Response> {
  // 字幕同样属于媒体内容：补库权限校验（与详情/播放一致）
  if (!await itemAccessible(env, userId, isAdmin, id)) return new Response("forbidden", { status: 403 });
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return new Response("not found", { status: 404 });
  // 多分片条目的流存在 parts_media 里，条目级 media_streams 可能为空：
  // 先按 URL 里的 sourceId（如 31654_cd1）取该分片的流，再退回条目级 / 所有分片。
  const want = Number(index);
  let streams: any[] = [];
  const pushStreams = (raw?: string | null) => {
    if (!raw) return;
    try {
      const arr = JSON.parse(String(raw));
      if (Array.isArray(arr)) streams.push(...arr);
    } catch { /* ignore */ }
  };
  const mm = String(sourceId || "").match(/_cd(\d+)$/);
  if (mm) pushStreams(partStoredSource(row, Number(mm[1])).streams);
  if (!streams.length) pushStreams(partStoredSource(row, 0).streams);
  if (!streams.length) pushStreams(String(row.media_streams || ""));
  // 还是没有就把所有分片的流都摊开（外挂字幕可能只挂在某一片上）
  if (!streams.length) {
    let list: Array<Record<string, unknown> | null> = [];
    try { list = row.parts_media ? JSON.parse(String(row.parts_media)) : []; } catch { list = []; }
    if (Array.isArray(list)) for (const p of list) if (p) pushStreams(typeof p.mediaStreams === "string" ? p.mediaStreams : JSON.stringify(p.mediaStreams || []));
  }
  if (!streams.length) return new Response("not found", { status: 404 });
  const st = streams.find((s) => Number(s.Index) === want && String(s.Type) === "Subtitle")
    || streams.find((s) => Number(s.Index) === want)
    || streams.filter((s) => s.Type === "Subtitle")[want];
  const p = st?.Path || "";
  if (!p) {
    // 内嵌字幕（DeliveryMethod=Embed）没有独立文件：emby-player 桌面版会对所有字幕流
    // 都拼 Subtitles/{idx}/Stream.vtt 去取。返回一个合法的空 VTT，避免客户端 404 报错；
    // 真正的内嵌字幕由播放器随视频流渲染，不需要我们代理。
    return new Response("WEBVTT\n\n", {
      headers: { "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "public, max-age=86400", "X-Embedded-Subtitle": "1" },
    });
  }
  const raw = await githubRaw(p, env);
  if (!raw) return new Response("not found", { status: 404 });
  const codec = String(st.Codec || "").toLowerCase();
  let body: BodyInit = raw.body || "";
  let mime = codec === "ass" || codec === "ssa" ? "text/plain" : codec === "vtt" ? "text/vtt" : "text/plain";
  // 客户端请求 Stream.vtt 但源是 SRT 时做基础转换（SRT 逗号毫秒→VTT 点毫秒，去序号行，加 WEBVTT 头）。
  if (format === "vtt" && codec !== "vtt" && codec !== "ass" && codec !== "ssa") {
    const txt = await raw.text();
    const lines = txt.replace(/\r/g, "").split("\n");
    const out: string[] = ["WEBVTT", ""];
    for (const line of lines) {
      if (/^\d+$/.test(line.trim())) continue;  // SRT 序号行
      out.push(line.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/, "$1.$2"));
    }
    body = out.join("\n"); mime = "text/vtt";
  } else if (format === "srt" && codec === "vtt") {
    const txt = await raw.text();
    body = txt.replace(/^WEBVTT\s*/, "").replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, "$1,$2").trim(); mime = "text/plain";
  } else if (format === "vtt") mime = "text/vtt";
  return new Response(body, { headers: { "Content-Type": `${mime}; charset=utf-8`, "Cache-Control": "public, max-age=86400" } });
}

/* ---------- 用户状态：继续观看 / 收藏 / 已看 ---------- */

/** /Users/{uid}/Items/Resume：有播放进度且未看完的条目 */

export async function embyTrailerStream(request: Request, env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT id, trailer FROM items WHERE id = ?1")
    .bind(Number(id)).first<{ id: number; trailer: string | null }>();
  const raw = String(row?.trailer || "");
  if (!raw || !/^https?:\/\//i.test(raw)) return new Response("no trailer", { status: 404 });

  // DMM 等源按地域封锁：直接给明确错误，别把对方的拦截页转给客户端
  try {
    const h = new URL(raw).hostname.toLowerCase();
    if (/(^|\.)dmm\.co\.jp$/.test(h)) {
      return new Response("预告片源（DMM）对服务器所在地区封锁，无法代理；正片播放不受影响", {
        status: 502, headers: { "X-Trailer-Blocked": "dmm-geo" },
      });
    }
  } catch { /* ignore */ }

  let target = raw;
  // 如果 trailer 指向我们自己的 115 播放接口，内部解析成真实 CDN 直链（不能 self-fetch Worker）
  if (/\/115\/url\/video(?!139)/i.test(raw)) {
    try {
      const u = new URL(raw);
      const pc = u.searchParams.get("pickcode") || "";
      if (!pc) return new Response("no pickcode", { status: 400 });
      const token = await loadV115Token(env);
      if (!token) return new Response("115 not authorized", { status: 503 });
      const ua = request.headers.get("User-Agent") || "Mozilla/5.0 (compatible; rust-em-cf/1.0)";
      target = (await getDirectUrl(token, pc, ua, env.EDGEONE_RELAY || "", { env })) || "";
      if (!target) return new Response("trailer resolve failed", { status: 502 });
    } catch { return new Response("trailer resolve failed", { status: 502 }); }
  }

  // 探测一跳：115 里的预告片文件本身可能是 .strm 文本（内容是真正的外部直链），
  // 若上游返回的是文本且内容是 http 链接，就跟随到真正的视频地址再代理。
  try {
    const probe = await fetch(target, {
      headers: { "User-Agent": request.headers.get("User-Agent") || PLAY_RESOLVE_UA, Range: "bytes=0-2047" },
      signal: AbortSignal.timeout(30000),
    });
    if (probe.ok) {
      // 不能靠 Content-Type：115 CDN 把 .strm 文本也返回成 application/octet-stream。
      // 直接读前 2KB 判内容：若整体是一行 http(s) 链接（strm 文本），就跟随到真正的视频地址。
      const head = (await probe.text()).replace(/^\uFEFF/, "").trim();
      const firstLine = head.split(/\r?\n/)[0].trim();
      // 内容很短（<2KB）且首行就是完整 URL，且不含二进制控制字符 → 判定为 strm 文本
      const hasBinary = /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(head);
      if (!hasBinary && head.length < 2048 && /^https?:\/\/\S+$/i.test(firstLine)) {
        if (firstLine !== target) target = firstLine;
      }
    }
  } catch { /* 探测失败就用原地址 */ }

  // 代理流量：转发 Range 与客户端 UA，把上游响应字节流直接返回
  const headers: Record<string, string> = {};
  for (const k of ["Range", "User-Agent", "Accept"]) {
    const v = request.headers.get(k);
    if (v) headers[k] = v;
  }
  // DMM 等外链 CDN 需要来源页 Referer，否则 403
  if (!headers["Referer"]) {
    try {
      const h = new URL(target).hostname;
      headers["Referer"] = h.includes("dmm") ? "https://www.dmm.co.jp/" : `${new URL(target).origin}/`;
    } catch { /* ignore */ }
  }
  try {
    const upstream = await fetch(target, { headers, signal: AbortSignal.timeout(30000) });
    const outHeaders = new Headers();
    for (const k of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag"]) {
      const v = upstream.headers.get(k);
      if (v) outHeaders.set(k, v);
    }
    outHeaders.set("X-Trailer-Proxy", raw.startsWith("https://re.icefire000.eu.org") ? "115-nested" : "external");
    outHeaders.set("X-Trailer-Target", target.slice(0, 100));
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  } catch (e) {
    return new Response("trailer proxy failed: " + String(e instanceof Error ? e.message : e).slice(0, 80), { status: 502 });
  }
}

/**
 * 带 -trailer 后缀的条目：Emby 客户端（实测 Moonfin 3.1.1）会把本地预告片
 * 当成独立条目，去请求 /Users/{uid}/Items/{id}-trailer 和
 * /Items/{id}-trailer/PlaybackInfo。之前这两个都是 404，表现为「点了预告片放不出来」。
 * 这里按父条目构造一个最小可播放的 Trailer DTO。
 */
export async function embyTrailerItem(env: Env, rawId: string, origin: string): Promise<Response> {
  const parentId = Number(String(rawId).replace(/-trailer$/i, ""));
  // 注意：items 表里简介列叫 plot，不是 overview（写错会 D1_ERROR 直接 500）
  const row = await env.DB.prepare("SELECT id, title, trailer, plot, poster FROM items WHERE id = ?1")
    .bind(parentId).first<{ id: number; title: string; trailer: string | null; plot: string | null; poster: string | null }>();
  const url = String(row?.trailer || "");
  if (!url || !/^https?:\/\//i.test(url)) return json({ error: "not found" }, 404);
  return json({
    Name: `${row?.title || "预告片"} - 预告片`,
    Id: `${parentId}-trailer`,
    ServerId: SERVER_ID,
    Type: "Trailer",
    MediaType: "Video",
    IsFolder: false,
    RunTimeTicks: 0,
    Overview: String(row?.plot || ""),
    CommunityRating: 0,
    ImageTags: {},
    BackdropImageTags: [],
    MediaSources: [trailerMediaSource(parentId, origin)],
    MediaSourceCount: 1,
  });
}

/** 预告片的 MediaSources（DirectStreamUrl 指到我们自己的代理） */
function trailerMediaSource(parentId: number, origin: string) {
  const u = `${origin}/Trailer/${parentId}/stream`;
  return {
    Id: `${parentId}-trailer`,
    Name: "预告片",
    Path: u,
    Protocol: "Http",
    Type: "Default",
    Container: "mp4",
    RunTimeTicks: 0,
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsTranscoding: false,
    IsRemote: true,
    MediaStreams: [],
    DirectStreamUrl: u,
  };
}

/** /Items/{id}-trailer/PlaybackInfo */
export async function embyTrailerPlaybackInfo(env: Env, rawId: string, origin: string): Promise<Response> {
  const parentId = Number(String(rawId).replace(/-trailer$/i, ""));
  const row = await env.DB.prepare("SELECT id, trailer FROM items WHERE id = ?1")
    .bind(parentId).first<{ id: number; trailer: string | null }>();
  const url = String(row?.trailer || "");
  if (!url || !/^https?:\/\//i.test(url)) return json({ error: "not found" }, 404);
  return json({
    MediaSources: [trailerMediaSource(parentId, origin)],
    PlaySessionId: crypto.randomUUID(),
  });
}

/** /Items/{id}/LocalTrailers：Emby 客户端详情页的「预告片」入口会先问这个 */
export async function embyLocalTrailers(env: Env, id: string, origin = ""): Promise<Response> {
  const row = await env.DB.prepare("SELECT id, title, trailer, runtime FROM items WHERE id = ?1")
    .bind(Number(id)).first<{ id: number; title: string; trailer: string | null; runtime: number }>();
  const url = String(row?.trailer || "");
  if (!url || !/^https?:\/\//i.test(url)) return json([]);
  return json([{
    Name: `${row?.title || "预告片"} - 预告片`,
    Id: `${row!.id}-trailer`,
    ServerId: SERVER_ID,
    ParentId: String(row!.id),
    Type: "Trailer",
    MediaType: "Video",
    IsFolder: false,
    RunTimeTicks: 0,
    MediaSources: [trailerMediaSource(row!.id, origin)],
    MediaSourceCount: 1,
    ImageTags: {}, BackdropImageTags: [], ProviderIds: {},
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: String(row!.id), ItemId: String(row!.id) },
  }]);
}

export async function embyVideo139(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const fileId = url.searchParams.get("fileId") || "";
  if (!fileId) return new Response("missing fileId", { status: 400 });
  const ua = request.headers.get("User-Agent") || "Mozilla/5.0 (compatible; rust-em-cf/1.0)";
  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(`https://v139-play.internal/${encodeURIComponent(fileId)}/${shortHash(ua)}`);
  try {
    const hit = await cache.match(key);
    if (hit) {
      const target = await hit.text();
      return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "private, max-age=300", "X-139-Cache": "hit" } });
    }
  } catch { /* ignore */ }
  const target = await d139Direct(env, fileId, ua);
  if (!target) return new Response("139 resolve failed", { status: 502 });
  // TTL 按签名有效期算（139 直链 X-Amz-Expires 通常 900s），别再用固定 240s：
  // 过期太早会让「播放一段时间后再拖动进度」重新解析，表现为卡 2~3 秒
  const left139 = signatureTtl(target, 240);
  const ttl139 = left139 < 300 ? 60 : Math.max(60, Math.min(left139 - 120, 1800));
  if (ctx) ctx.waitUntil(cache.put(key, new Response(target, { headers: { "Cache-Control": `public, max-age=${ttl139}` } })).catch(() => {}));
  return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "private, max-age=300", "X-139-Cache": "miss" } });
}

export async function embyV115Video(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const pickcode = url.searchParams.get("pickcode") || "";
  // 多账号：strm 里的 /115/url/video 带 acct 参数（老数据没有就从 path 推断）
  const acct = url.searchParams.get("acct") || accountFromPath(url.searchParams.get("path") || "", "115") || "default";
  // 115 的签名直链（f=1）绑定【生成时的 UA】：必须用客户端自己的 UA 生成，
  // 客户端再用同一个 UA 取 CDN 才能过签名校验（实测同 UA 206、换 UA 403）
  const ua = resolveUa(request);
  if (!pickcode) return new Response("missing pickcode", { status: 400 });

  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(`https://v115-play.internal/v3/${encodeURIComponent(acct)}/${encodeURIComponent(pickcode)}/${shortHash(ua)}`);
  try {
    const hit = await cache.match(key);
    if (hit) {
      const target = await hit.text();
      return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "private, max-age=300", "X-115-Cache": "hit" } });
    }
  } catch { /* ignore */ }

  // 失败/限流标记也走同一个边缘缓存：客户端一重试就会连续打 115，
  // 实测会把账号打进 770004「已达到当前访问上限」，表现为「以前秒播现在播不了」
  // 详情/PlaybackInfo 已经解析过就直连命中，避免第二次 downurl
  try {
    const hit115 = await cache.match(v115LinkKey(pickcode, ua, acct));
    if (hit115) {
      const target0 = await hit115.text();
      if (target0) {
        return new Response(null, { status: 302, headers: { Location: target0, "Cache-Control": "private, max-age=300", "X-115-Cache": "linkhit" } });
      }
    }
  } catch { /* ignore */ }

  const errKey = new Request(`https://v115-play.internal/v3err/${encodeURIComponent(acct)}/${encodeURIComponent(pickcode)}/${shortHash(ua)}`);
  try {
    const bad = await cache.match(errKey);
    if (bad) {
      const info = await bad.json<{ status: number; msg: string; retry?: number }>();
      return new Response(info.msg, {
        status: info.status,
        headers: { "Retry-After": String(info.retry || 30), "X-115-Cache": "errhit" },
      });
    }
  } catch { /* ignore */ }

  // 全局限流闸门（对齐 QMS ThrottleManager）：一旦撞到 770004/406，
  // 所有 115 解析在 60 秒内直接短路，避免每个 isolate 都去撞额度
  // 播放优先（对齐 QMS QueuedRequest.Playback）：撞限流时播放请求"快速失败"，
  // 只等 10 秒就允许再试——重试只会打到上面这道闸门，不会再消耗 115 额度。
  // 缓存命中的请求在闸门之前就返回 302，所以已缓存的片子不受限流影响。
  const gateKey = new Request("https://v115-play.internal/throttled");
  try {
    if (await cache.match(gateKey)) {
      return new Response("115 限流中，约 10 秒后可重试（重试不会再打 115）", {
        status: 429,
        headers: { "Retry-After": "10", "X-115-Throttled": "1", "X-115-Priority": "playback" },
      });
    }
  } catch { /* ignore */ }

  const token = await loadV115Token(env, acct);
  if (!token) return new Response("115 not authorized", { status: 503 });

  const putErr = (status: number, msg: string, retry = 30) => {
    const body = JSON.stringify({ status, msg, retry });
    const p = cache.put(errKey, new Response(body, {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${retry}` },
    })).catch(() => {});
    if (ctx) ctx.waitUntil(p);
  };

  // 只取原文件直链：直连 115 downurl，不转发任何视频字节。
  // 签名绑定上面的客户端 UA；拿不到直链就 502，绝不降级 HLS / 代理。
  let target: string | null = null;
  let via = "downurl";
  const errs: string[] = [];
  try { target = await getDirectUrl(token, pickcode, ua, env.EDGEONE_RELAY || "", { env }); via = "downurl"; } catch (e) {
    errs.push("downurl:" + String(e instanceof Error ? e.message : e).slice(0, 60));
  }
  // 不回退到中转：中转签发的直链绑定中转侧 IP，客户端取不到视频
  // 只要直链：不再回退 HLS（用户要求）。拿不到就报错，让问题暴露出来
  if (!target) {
    // 770004 = 115 访问频率上限：短期别再打它，返回 429 让客户端退避
    const limited = errs.some((x) => x.includes("770004"));
    // 406：额度已用完，需要更高等级 VIP；同样属于"别再打"的情况
    const quota = errs.some((x) => x.includes("code=406"));
    const status = (limited || quota) ? 429 : 502;
    const msg = quota
      ? "115 额度已用完（406）：需要更高等级 VIP 才能提升调用额度"
      : limited
        ? "115 访问过于频繁（770004），请稍后重试"
        : "115 拒绝直链：网盘返回 590031/911（应用权限或文件已移动）";
    if (limited || quota) {
      // 打开全局闸门 60 秒（QMS 同样是 1 分钟）
      const g = cache.put(gateKey, new Response("1", { headers: { "Cache-Control": "public, max-age=60" } })).catch(() => {});
      if (ctx) ctx.waitUntil(g);
    }
    putErr(status, msg, limited ? 10 : 20);
    return new Response(msg, {
      status, headers: { "X-115-Diag": errs.join(" | ").slice(0, 300) || "both empty", "Retry-After": limited ? "60" : "20" },
    });
  }

  const ttl = v115Ttl(target);
  if (ctx) ctx.waitUntil(cache.put(key, new Response(target, { headers: { "Cache-Control": `public, max-age=${ttl}` } })).catch(() => {}));
  return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "private, max-age=300", "X-115-Cache": "miss", "X-115-Via": via } });
}
