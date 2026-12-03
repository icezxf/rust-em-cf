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
仓库 strm/                    每个视频一个 .strm，内容是本机播放地址
仓库 meta/                    海报 / 缩略图 / 演员头像（元数据）
   │  扫描脚本解析 → 写入 D1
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
src/            Worker 服务端（13 个文件）
  index.ts        路由入口
  emby/           Emby API 兼容层（按职责拆分）
    index.ts        统一出口（re-export）
    shared.ts       基础工具 / DTO 构造 / 边缘缓存
    playback.ts     播放链路：PlaybackInfo / 302 直链 / 字幕 / 预热
    items.ts        条目列表 / 详情 / 分集 / 筛选 / 搜索 / 相似
    images.ts       条目图片 / 人物图片 / 远程图片
    users.ts        认证 / 用户 / 会话 / 播放进度 / 收藏 / 已看
    people.ts       人物 / 合集(BoxSet)
  web.ts          管理端 API
  v115.ts         115 驱动（OAuth / 令牌刷新 / 直链）
  drive139.ts     移动云盘驱动
  driveopenlist.ts OpenList 驱动
  driveaccounts.ts 多账号表  db.ts D1  db 层
  perms.ts        库权限    util.ts 工具    ghsecrets.ts 写 GitHub Secrets

public/         网页前端（index.html / app.js / style.css / qrcode.min.js）

scripts/        GitHub Actions 用脚本
  sync-115.mjs  sync-139.mjs  sync-openlist.mjs   同步三个网盘 → 仓库 strm/
  scan-offline.mjs                                扫描 strm → 写 D1
  actors.mjs  actor-sync.mjs  thumbs.mjs          演员资料 / 头像 / 缩略图
  covers.mjs                                      拼接封面
  migrate-actor-names.mjs  bump-assets.mjs        工具

meta/           元数据（由 Actions 生成并提交）
  actors/  演员资料 + 头像      covers/  海报      thumbs/  缩略图海报

strm/           每个视频的播放地址文件（由同步脚本生成）

schema.sql      D1 建表（14 张表，唯一 DDL）
.github/workflows/  7 个自动化流程
```

## 自动化流程

| 工作流 | 触发 | 作用 |
|---|---|---|
| `sync-openlist.yml` | 每天 09:37 / 21:37 | 矩阵并行同步 115 / 139 / OpenList |
| `scan.yml` | 每天 10:17 / 22:17 | 扫 `strm/` 写 D1，并生成封面 |
| `thumbs.yml` | 手动 / 脚本变更 | 生成缩略图与演员头像 |
| `actor-sync.yml` | 手动 | 从 actor-em 拉演员资料 |
| `diag-139.yml` | 手动 | 139 网络诊断 |
| `gdrive-mirror.yml` / `onedrive-mirror.yml` | 手动 | 把仓库 `strm/` 镜像上传到 Google Drive / OneDrive（备份用） |

## 网页管理端

登录后（仅 `isAdmin`）四个页面：**电影 / 剧集 / 演员 / 设置**。
设置页模块：系统诊断、同步、媒体库管理、用户与账号、115 授权、移动云盘、OpenList。
所有增删改都走弹窗，一行一个实体（账号 / 用户 / 媒体库）。

## 部署

1. **建 D1**
   ```bash
   npx wrangler d1 create rust-em-cf-db      # 记下 database_id，填进 wrangler.toml
   npx wrangler d1 execute rust-em-cf-db --remote --file=schema.sql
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
   npm run deploy          # = bump-assets（版本号取 git SHA）+ wrangler deploy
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
