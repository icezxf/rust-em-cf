# Rust-Em CF

Cloudflare Worker + D1 的轻量 Emby 兼容媒体服务器。
**媒体文件（`.strm` / `.nfo` / 图片）放在本仓库的 `public/media/` 目录，扫描由 GitHub Actions 离线完成**，写入 D1；Worker 负责 Emby API / 登录 / 列表 / 302 播放。不再依赖 AList。

> 全新项目，从 cfem 骨架迁移改造；不依赖也不修改旧的 cfem 线上服务/数据。

## 架构

```
你把 strm/nfo/jpg 同步进仓库 public/media/
        │
        ▼ GitHub Actions（push 触发 / 定时 / 手动）
  scripts/scan-offline.mjs 读本地目录 → 解析 NFO → D1 写入
        │
        ▼
Cloudflare Worker (rust-em-cf)
  ├─ Emby API (/emby/* 及根路径兼容)
  ├─ Web API (/api/*) + 静态页面
  ├─ D1      媒体库 / 条目 / Token / 会话
  └─ GH raw  用 GH_TOKEN 读仓库里的图片/strm，代理给客户端（私有仓库）
        │
        ▼
     strm 里的网盘直链（客户端播放，视频不经过 Worker）
```

## 媒体目录

```
public/media/
├── movies/      # 电影：.strm + 同名 .nfo + poster.jpg/fanart.jpg
└── tvshows/     # 剧集：季目录 + SxxExx.strm + tvshow.nfo 等
```

- 目录内容由你同步进仓库（推送到 `main` 即触发扫描）。
- `config/libraries.yml` 定义库：`id`（稳定）、`name`、`type`（movies/tvshows）、`paths`（相对 `public/media/`）。

```yaml
libraries:
  - id: 1
    name: 电影
    type: movies
    paths: [movies]
  - id: 2
    name: 剧集
    type: tvshows
    paths: [tvshows]
```

要改媒体库：改配置 → 提交 → Actions 扫描。网页端媒体库增删已停用（只读展示）。

## 扫描

- 触发：`public/media/**` 或配置有 push；每天 UTC 02:17/14:17 定时；手动 Run workflow。
- 增量：默认按文件 `mtime` 跳过未变化的 `.strm`；`--full` 全量重扫。
- 逻辑与原版一致：NFO 解析（标题/简介/年份/类型/标签/时长）、同目录图片匹配、剧集 `SxxExx`/Season 目录识别、Series/Season/Episode 三级入库、稳定 ID。
- 图片路径存为仓库相对路径 `public/media/...`，Worker 用 `GH_TOKEN` 从 GitHub raw 读取后代理给客户端（不进 Worker bundle，不占 CF 存储）。raw 响应在边缘缓存 24h。

## 播放

- D1 存每条 strm 里的直链；`/Videos/{id}/stream` 跟随一次跳转后 302 给客户端，视频流不经过 Worker。
- 302 带 `Cache-Control: no-store`，不让 CDN 缓存带签名的直链。

## 部署

### 1. D1（已创建）

```
database_name = rust-em-cf-db
database_id   = 61b19046-ff85-4f11-9b8e-ed6ff5e46540
```

换库时：
```bash
npx wrangler d1 create rust-em-cf-db
npx wrangler d1 execute rust-em-cf-db --remote --file=./schema.sql
```

### 2. Secrets（GitHub 仓库 Settings → Secrets）

```
CF_D1_DATABASE_ID     61b19046-ff85-4f11-9b8e-ed6ff5e46540
CLOUDFLARE_API_TOKEN  <有 D1 Edit + Workers Scripts Edit 权限的 token>
CLOUDFLARE_ACCOUNT_ID <account id>
```

Worker 的 Secret（`wrangler secret put`，不进 GitHub Actions）：
```
ADMIN_PASSWORD  <登录密码>
GH_TOKEN        <能读本私有仓库的 GitHub token；Worker 用它代理图片>
```
可选环境变量 `MEDIA_REPO`（默认 `icezxf/rust-em-cf`）、`MEDIA_BRANCH`（默认 `main`）。

### 3. 部署 Worker

```bash
npm ci
npm run deploy
```

Worker 地址：`https://rust-em-cf.2435817633.workers.dev`

### 4. 首次使用

1. 把媒体文件同步进 `public/media/movies` 和 `public/media/tvshows`，推送；
2. Actions 自动扫描（或手动触发），写入 D1；
3. 打开 Worker 地址，管理员登录，确认媒体库和海报；
4. Emby 客户端填 Worker 地址 + 管理员账号。

## 与旧 cfem / 原 rust-em 的差异

- 数据源从 AList API 换成仓库本地目录，去掉所有 AList 依赖（配置、token、目录浏览）。
- 扫描不受 Worker CPU/子请求限制；图片走静态托管。
- 不做封面拼接、MediaInfo 探测、转码。
- 旧 cfem 的 71 条数据不受影响。

## 开发

```bash
npm ci
npx wrangler d1 execute rust-em-cf-db --local --file=./schema.sql
npm run dev
```
