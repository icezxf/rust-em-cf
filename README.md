# Rust-Em CF

Cloudflare Worker + D1 + AList 的轻量 Emby 兼容媒体服务器。
视频留在网盘，Worker 只做 Emby API / 登录 / 列表 / 302 播放；**扫描改由 GitHub Actions 离线完成**，避免 AList 后面的网盘（115）风控。

> 全新项目，从 cfem 骨架迁移改造；不依赖也不修改旧的 cfem 线上服务/数据。

## 架构

```
Emby 客户端 / 浏览器
        │  HTTPS
        ▼
Cloudflare Worker (rust-em-cf)
  ├─ Emby API (/emby/* 及根路径兼容)
  ├─ Web API (/api/*) + 静态页面
  ├─ D1      媒体库 / 条目 / Token / 会话
  └─ AList   图片代理、strm 读取（播放时）
        │
        ▼ GitHub Actions（离线，每天 2 次）
  AList /api/fs/list + /api/fs/get → D1 写入
        │
        ▼
     115 网盘（视频本体不经过 Worker）
```

## 媒体库配置

见 `config/libraries.yml`：

```yaml
libraries:
  - id: 1
    name: 电影
    type: movies
    paths:
      - /strm/movies
  - id: 2
    name: 剧集
    type: tvshows
    paths:
      - /strm/tvshows
```

- `id` 必须显式且稳定，写入 D1 用 upsert，顺序变动不会导致条目错位。
- `type` 只有 `movies` / `tvshows`。
- `paths` 是 AList 里的绝对路径，一个库可多路径。
- 风控参数在 `defaults`：`delay_ms` / `jitter_ms` / `page_size` / `refresh`。

要改媒体库：**改这个文件 → 提交 → 等 Actions 扫描或手动触发**。网页端的媒体库增删已停用。

## 扫描

- 定时：`schedule` 每天 UTC 02:17 / 14:17（约北京 10:17 / 22:17），GitHub 高峰会延迟。
- 手动：Actions → *Offline Scan AList to D1* → Run workflow；勾选 `full` 可全量重扫。
- 增量：默认按 `mtime` 跳过未变化的 `.strm`，只对变化的条目读 strm 内容和 NFO。
- 防风控：串行列目录、`refresh=false`、随机延迟、429/5xx 指数退避、token 一次运行内复用。
- 每个 `.strm` 里的 URL 会存进 D1；播放时优先 302 到这个链接。若链接是 AList `/d/...`，交给客户端访问，让 AList 按客户端 IP 生成临时直链。

## 部署

### 1. 建 D1 并初始化

数据库已创建：`rust-em-cf-db`
```
database_id = 61b19046-ff85-4f11-9b8e-ed6ff5e46540
```
绑定见 `wrangler.toml`。如换账号/重建库：

```bash
npx wrangler d1 create rust-em-cf-db
npx wrangler d1 execute rust-em-cf-db --remote --file=./schema.sql
```

### 2. Secrets

GitHub 仓库 Settings → Secrets and variables → Actions：

```
ALIST_URL             https://ali.icefire000.eu.org
# AList 凭据二选一：
#  A) 用户名+密码（推荐，脚本自动登录并在 token 过期时重登）
ALIST_USER            <alist 用户名>
ALIST_PASSWORD        <alist 密码>
#  B) 现成 token（过期需手动更新；与 A 至少给一组）
ALIST_TOKEN           <alist token>
CF_D1_DATABASE_ID     61b19046-ff85-4f11-9b8e-ed6ff5e46540
CLOUDFLARE_API_TOKEN  <有 D1 Edit 权限的 token>
CLOUDFLARE_ACCOUNT_ID <account id>
```

部署 Worker 还需要（本地/CI）：
```bash
wrangler secret put ADMIN_PASSWORD
```

AList 的图片代理地址/token 仍可在网页“设置”里配置（存 D1 settings），Actions 用上面的 Secrets。

### 3. 部署 Worker

```bash
npm ci
npm run deploy
```

### 4. 首次配置

1. 打开 Worker 地址；
2. 用管理员密码登录（默认 `admin/admin`，或 `ADMIN_PASSWORD`）；
3. 设置里确认 AList 地址/Token 已填；
4. 去 Actions 触发一次离线扫描；
5. Emby 客户端填 Worker 地址 + 管理员账号。

## 与旧 cfem 的差异

- 扫描入口从网页移到 GitHub Actions；配置文件集中管理媒体库。
- 扫描改为整库一次完成，不受 Worker 单次 CPU/子请求限制。
- D1、Worker 全是新的，旧 cfem 的 71 条数据不受影响。
- 封面拼接/MediaInfo 探测/转码仍不做（与需求一致：封面暂时不要）。
- 图片仍走 Worker 代理；大库后续可改 R2 直出。

## 开发

```bash
npm ci
npx wrangler d1 execute rust-em-cf-db --local --file=./schema.sql
npm run dev
```
