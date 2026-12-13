# Rust-Em CF

Cloudflare Worker + D1 的 Emby / Jellyfin 兼容媒体服务。
网盘里的视频**不经过服务端**：客户端播放时一律拿到 `302` 到网盘真实 CDN 地址，Worker 只做解析。

## 核心原则

- **播放只给 302**：`/emby/Videos/{id}/stream` → 302 到网盘签名直链，零视频流量。
- **不做转码、不代理视频**，拿不到直链就报错，绝不降级成 HLS 或中转。
- **网页端仅管理员可用**：只做网盘账号 / 媒体库 / 同步 / 诊断的管理入口。

## 网盘驱动

三个驱动共用一套「账号 → 同步目录 → 条目」模型：

| 驱动 | 授权方式 | 目录前缀 |
|---|---|---|
| 115 网盘 | 扫码（OAuth，需选 OpenList 应用） | `strm/115/<账号>/...` |
| 移动云盘（139） | 扫码授权 | `strm/139/<账号>/...` |
| OpenList | 地址 + 用户名密码 | `strm/openlist/<账号>/...` |

- 支持**多账号**，账号名用真实授权账号名。
- 同步哪些目录由网页端勾选决定，**不勾选 = 不同步**（不做全盘同步）。
- 115 注意：`refresh_token` 一次性且会轮换，服务端用跨 isolate 锁串行刷新，避免把令牌链烧掉；取直链走 `open/ufile/downurl`，受 115 访问额度限制（`770004`）。

## 架构

```
网盘（115 / 139 / OpenList）
   │  同步脚本在 GitHub Actions 里跑（不在 Worker 里跑）
   ▼
OneDrive strmcf/（媒体树，面板 library_root 配置）
   │  每个视频一个 .strm，内容是本机播放地址；海报 / nfo / mediainfo 同树
   │  扫描脚本（scan-offline）读 OneDrive delta → 解析 → 写入 D1
   ▼
Cloudflare Worker  rust-em-cf
   ├─ /emby/*   Emby API 兼容（列表、详情、图片、播放 302）
   ├─ /api/*    管理端 API（登录、账号、媒体库、同步、诊断）
   ├─ D1        媒体库 / 条目 / 用户 / 令牌 / 配置
   └─ GitHub raw 私有仓库里的图片与 strm（带边缘缓存）
   │
   ▼
Emby 客户端：拿到 302 → 直连网盘 CDN 播放
```

## 仓库结构

```
src/            Worker（Cloudflare），按职责分组
  index.ts      入口 / 路由分发
  api/          web.ts（面板/管理 API）、scrape.ts（刮削配置）
  drives/       网盘驱动：v115 / drive139 / driveopenlist / driveaccounts
  infra/        db / graph / github / fetcher / layout / schema / perms / subtitles / syncroot / types / util
  emby/         Emby 兼容层（items / images / playback / people / users / shared）
  javdb.ts      JavDB 评分抓取
  
public/         网页前端（index.html / app.js / style.css / qrcode.min.js）

scripts/        GitHub Actions 用脚本
  sync-115.mjs  sync-139.mjs  sync-openlist.mjs   同步三个网盘 → 媒体树（OneDrive）
  scan-offline.mjs                                扫描媒体树 → 写 D1（delta + 全量）
  scrape/run.mjs + scrape/lib/                    刮削（移动 / 上传 / strm / 元数据）
  actor-sync.mjs                                  演员资料同步（actor-em → persons 表）
  db-migrate.mjs                                  D1 索引/重复数据迁移（默认 dry-run）
  db-clean-orphans.mjs                            清理孤立 user_data / play_history（默认 dry-run）
  test-all.mjs                                    全部自检的唯一入口（当前 10 个）

（无 strm/ 目录：媒体树在 OneDrive，D1 里的 strm_path 只是逻辑前缀）

src/infra/schema.ts   D1 建表（唯一来源，19 张表 + 28 索引；新库首次用时自动执行）
.github/workflows/  6 个自动化流程（见下表）

详细的技术债与「已评估但不做」清单见 [TECH_DEBT.md](TECH_DEBT.md)。
```

## 自动化流程

| 工作流 | 触发 | 作用 |
|---|---|---|
| `scan.yml` | push + 每 12h（10:17 / 22:17 北京）+ 手动 | 扫 OneDrive 媒体树 → 写 D1 → 部署 Worker |
| `sync-openlist.yml` | 手动 | 矩阵并行同步 115 / 139 / OpenList（共用 `media-netdisk` 锁，保证 QPS=1） |
| `scrape.yml` | 手动 | 刮削（按 `(driver,account)` 分片）→ 触发 scan |
| `actor-sync.yml` | 手动 | 从 actor-em 拉演员资料 → persons |
| `dict-sync.yml` | 每周一 + 手动 | 同步刮削字典 |
| `verify.yml` | 手动 | 探测线上端点 |

## 网页管理端

登录后（仅 `isAdmin`）五个页面：**电影 / 剧集 / 演员 / 刮削 / 设置**。
设置页模块：系统诊断、同步、媒体库管理、用户与账号、115 授权、移动云盘、OpenList。
所有增删改都走弹窗，一行一个实体（账号 / 用户 / 媒体库）。

## 部署

1. **建 D1**
   ```bash
   npx wrangler d1 create rust-em-cf-db      # 记下 database_id，填进 wrangler.toml
   # 新库建表：src/infra/schema.ts（19 表 + 28 索引）；存量库的索引用 scripts/db-migrate.mjs --apply 迁移
   ```
2. **Worker Secrets**（`npx wrangler secret put <NAME>`）
   - `GITHUB_TOKEN` 读私有仓库的图片/strm
   - 管理员密码由网页端登录使用（首次登录后可在设置页改密）
3. **GitHub Actions Secrets**（仓库 Settings → Secrets）
   - 部署：`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`CF_D1_DATABASE_ID`
   - 仓库写入：`GH_TOKEN`
   - OpenList：`OPENLIST_URL`、`OPENLIST_USER`、`OPENLIST_PASSWORD`（或 `OPENLIST_TOKEN`）
   - 其它：`ALIST_STRM_ROOT`（分片根）、`GDRIVE_*` / `ONEDRIVE_*`（仅镜像用）
4. **部署**
   ```bash
   npm run deploy          # = wrangler deploy（前端版本号在 public/index.html 的 APP_VERSION，改前端时手动升）
   ```
5. **验证**
   ```bash
   curl -s https://<你的域名>/System/Info/Public          # Emby 公开信息
   curl -s -X POST -H 'Content-Type: application/json' \
        -d '{"username":"admin","password":"..."}' https://<你的域名>/api/login
   ```
   网页端登录后，设置页「系统诊断」会逐项检查 D1 / 网盘 / 播放探活。

## 已知注意点

- **115 访问额度**：`downurl` 有频率上限（`770004`）。服务端会缓存失败结果并开 60 秒全局闸门，避免客户端重试把额度打光。
- **115 应用选择**：扫码时必须选 **OpenList** 那个应用，其它应用可能只能读目录、不能取直链（`590031`）。
- **115 文件移动会失效**：`.strm` 里存的是 `pickcode`，网盘里文件改名/移动后需重新同步该库。
- 片源是 `.strm`，Emby 直接读外链；不支持直链的网盘无法播放。
- **115 授权会过期**：Worker 每 5 分钟检查、到期前 30 分钟自动刷新（QMS 同款节奏）；
  若 `refresh_token` 本身失效只能到面板重新扫码。详见 [TECH_DEBT.md](TECH_DEBT.md) 第六节。
- **默认账号**：写路径（授权 / 刷新）必须显式指定账号，不做 default 兜底；
  读路径（播放老 strm）允许退回第一个账号。
