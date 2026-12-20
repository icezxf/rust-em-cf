/**
 * Emby API 兼容层 —— 统一出口 + 接口对照表
 *
 * 排查问题时先查这张表定位文件，再到对应模块里找函数。
 * 所有函数都在本目录内，`src/index.ts` 只 import 这一个入口。
 *
 * ── shared.ts   基础工具 / DTO 构造 / 边缘缓存 / 图片读取 ─────────────────
 *   edgeJson                    带边缘缓存的 JSON 响应包装（多数端点都走它）
 *   itemDto / viewDto / userDto 各实体的 DTO 构造
 *   githubRaw                   读私有仓库资源（图片、strm）
 *   playCacheKey / signatureTtl 播放缓存键与签名有效期解析
 *
 * ── playback.ts 播放链路（客户端播放相关的改动都在这）───────────────────
 *   GET  /Items/{id}/PlaybackInfo      → embyPlaybackInfo   播放决策 + 预热直链
 *   GET  /Videos/{id}/stream           → embyStream         302 到网盘真实直链
 *   GET  /Videos/{id}/Subtitles/{i}    → embySubtitle       字幕
 *   GET  /Items/{id}/Download          → embyDownload       下载
 *   GET  /Items/{id}/LocalTrailers     → embyLocalTrailers  本地预告
 *   GET  /Trailer/{id}/stream          → embyTrailerStream  预告片播放
 *   GET  /115/url/video                → embyV115Video      115 直链解析
 *   GET  /115/url/video139             → embyVideo139       139 直链解析
 *
 * ── items.ts    条目 / 列表 / 筛选 / 搜索 ────────────────────────────────
 *   GET  /Items                        → embyItems          列表、筛选、分页
 *   GET  /Items/{id}                   → embyItemDetail     详情
 *   DELETE /Items/{id}[/Delete]        → embyDeleteItem     删除条目（admin，联动网盘+镜像+D1）
 *   GET  /Items/Latest                 → embyLatest         最近添加
 *   GET  /Items/Counts                 → embyCounts         计数
 *   GET  /Items/Filters[,/Filters2]    → embyFilters        筛选项
 *   GET  /Genres /Tags /Years          → filterFacet        分类聚合
 *   GET  /Search/Hints                 → searchHints        搜索建议
 *   GET  /Shows/NextUp                 → embyNextUp         待看
 *   GET  /Shows/{id}/Similar           → embySimilar        相似
 *   GET  /Shows/{id}/Episodes          → embyEpisodes       分集列表
 *   GET  /Shows/{id}/Seasons           → embySeasons        季列表
 *   GET  /Items/{id}/Ancestors         → embyAncestors(Full) 上级路径
 *   GET  /Items/{id}/ExternalIdInfos   → embyExternalUrls   外部链接
 *   GET  /UserViews                    → embyViewsAsItems   视图（当条目列表返回）
 *
 * ── images.ts   图片 ────────────────────────────────────────────────────
 *   GET  /Items/{id}/Images/{type}     → embyImage          条目海报/背景
 *   GET  /Persons/{id}/Images/{type}   → embyPersonImage    人物头像
 *   GET  /Items/{id}/RemoteImages      → embyRemoteImages   远程图库
 *
 * ── users.ts    认证 / 会话 / 用户数据 ───────────────────────────────────
 *   POST /Users/AuthenticateByName     → embyAuthenticate   登录
 *   GET  /Users/Public /Users/Me       → embyPublicUsers / embyUser
 *   GET  /Users/{id}/Views             → embyViews          媒体库视图
 *   GET  /Sessions                     → embySessions       会话列表
 *   POST /Sessions/Playing[/Progress]  → embyPlaying        播放进度上报
 *   POST /Sessions/Logout              → embyLogout
 *   GET  /Users/{id}/Items/Resume      → embyResume         继续观看
 *   GET  /Users/{id}/FavoriteItems     → embyFavorite       收藏
 *   POST /Users/{id}/PlayedItems       → embyPlayed         标记已看
 *   POST /Users/{id}/HiddenFromResume  → embyHideFromResume
 *   requireUser / publicUser / policy  鉴权与策略（内部用）
 *
 * ── people.ts   人物 / 合集 ─────────────────────────────────────────────
 *   GET  /Persons/{name}               → embyPerson         人物详情
 *   GET  /Persons/{name}/Items         → embyPersonItems    作品列表
 *   GET  /Items?IncludeItemTypes=BoxSet→ embyBoxSets        合集列表
 *   GET  /Items/{id} (BoxSet)          → embyBoxSetDetail   合集详情
 */
// Emby API 兼容层统一出口（按职责拆分）
export * from "./shared";
export * from "./playback";
export * from "./items";
export * from "./images";
export * from "./users";
export * from "./people";

export { embyPersons } from "./people";

export { embyItemImages } from "./images";
