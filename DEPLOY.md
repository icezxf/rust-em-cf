# 部署指南：Cloudflare Worker + D1

本项目是一个 Emby 兼容媒体服务器：

```
AList /strm  ──同步──▶  仓库 strm/（.strm/.nfo/图片）
                              │
                    GitHub Actions 扫描（离线）
                              │  写 D1
                              ▼
                   Cloudflare Worker（Emby API）
                    ├─ 图片：从 GitHub raw 读 + CF 边缘缓存
                    ├─ 播放：302 到网盘 CDN
                    └─ 管理页 /api/*
```

视频流不经过 Worker；Worker 只做 API、鉴权、图片代理和 302 跳转。

---

## 1. 前置条件

- Cloudflare 账号（免费版即可；D1 免费额度 10 万行写入/天）
- GitHub 仓库（本项目为私有仓库 `icezxf/rust-em-cf`）
- Node.js 20+ / npm
- 一个 AList/OpenList 实例（本项目用 `https://ali.icefire000.eu.org`）

---

## 2. 创建 D1 数据库

一次性操作：

```bash
npx wrangler d1 create rust-em-cf-db
```

把返回的 `database_id` 填进 `wrangler.toml`：

```toml
[[d1_databases]]
binding = "DB"
database_name = "rust-em-cf-db"
database_id = "<你的 database_id>"
```

初始化表结构：

```bash
npx wrangler d1 execute rust-em-cf-db --remote --file=./schema.sql
```

表结构变化时（历史迁移）按 `migration_*.sql` 逐个执行，例如：

```bash
npx wrangler d1 execute rust-em-cf-db --remote --file=./migration_persons.sql
```

当前项目已有库 id：`61b19046-ff85-4f11-9b8e-ed6ff5e46540`（不用重建）。

---

## 3. 配置（两类，别混淆）

### 3.1 仓库文件配置（进 git）

| 文件 | 内容 | 说明 |
|---|---|---|
| `config/openlist.yml` | `url` / `username` / `password` | AList 登录凭据；**私有仓库才这么放** |
| `config/shards.txt` | 每行一个 `/strm` 下的相对目录 | 并行/分片同步用；如 `移动/整理完成/电影` |
| `config/libraries.yml` | 媒体库定义 | 初次建库用；日常以 D1 里的 libraries 表为准 |
| `wrangler.toml` | Worker 名、D1 绑定、assets | 部署配置 |

### 3.2 GitHub Actions Secrets

仓库 Settings → Secrets and variables → Actions → New repository secret：

| Secret | 用途 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 有 D1 Edit + Workers Scripts Edit 权限的 CF API Token |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID |
| `GH_TOKEN` | 能读本私有仓库的 GitHub PAT；Worker 用它读图片/缩略图 |
| `OPENLIST_URL` | AList 地址（如与 `config/openlist.yml` 不同可用） |
| `OPENLIST_USER` / `OPENLIST_PASSWORD` | AList 账号密码 |
| `CF_D1_DATABASE_ID` | D1 数据库 id（扫描脚本写库用） |

同步脚本优先读 `config/openlist.yml`，Secrets 作为兜底。

### 3.3 Worker Secrets（本地命令行设置，不进 git）

```bash
# 仅在本地/一次性部署时执行
npx wrangler secret put ADMIN_PASSWORD   # 管理页面初始密码
npx wrangler secret put GH_TOKEN         # 读私有仓库的 GitHub PAT
```

可选（有默认值，一般不填）：
```bash
npx wrangler secret put MEDIA_REPO    # 默认 icezxf/rust-em-cf
npx wrangler secret put MEDIA_BRANCH  # 默认 main
```

---

## 4. 部署 Worker

### 方式 A：本地部署

```bash
npm ci
npm run typecheck      # 可选：tsc --noEmit
npm run deploy         # = wrangler deploy
```

部署后地址：

```
https://rust-em-cf.2435817633.workers.dev
```

自定义域名（如 `re.icefire000.eu.org`）在 Cloudflare Dashboard → Workers & Pages → 你的 Worker → Settings → Triggers → Custom Domains 添加。

### 方式 B：GitHub Actions 自动部署

`.github/workflows/scan.yml` 在扫描完成后会自动执行 `npx wrangler deploy`（带 3 次重试）。所以只要推送代码或手动跑扫描，Worker 会自动更新。

注意：**每次改 `src/*.ts` 后必须重新部署**（本地 `npm run deploy` 或跑一次扫描 workflow）。"推送到 GitHub"本身不会更新 Worker。

---

## 5. 日常数据流

### 5.1 同步 strm（AList → 仓库）

`.github/workflows/sync-openlist.yml`：

| 模式 | 触发 | 行为 |
|---|---|---|
| 增量（默认） | 定时 / 手动 | 用目录缓存（6h），只补新增/变化文件 |
| `--full` | 手动勾选 full | 重新列目录 + **清理 AList 已删除的媒体**；已有文件跳过 |
| `--force` | 手动勾选 force | 强制重新下载所有文件（很慢，仅怀疑文件损坏时用） |

源固定为 AList 的 `/strm`，目标固定为仓库 `strm/`，**完整镜像保留目录层级**。

网页端按钮对应：
- 增量同步 / 全量同步 / 强制重下

### 5.2 扫描入库（仓库 → D1）

`.github/workflows/scan.yml`：

| 模式 | 触发 | 行为 |
|---|---|---|
| 增量 | `strm/**` 有 push / 定时 / 手动 | 只处理 mtime 变化的条目 |
| 全量 | 手动勾选 full | 重扫所有条目 + **清理 D1 孤儿条目 + 失效封面** |

扫描会：
1. 解析 `.nfo`（标题/简介/年份/类型/标签/评分/演员/导演）
2. 读 `-mediainfo.json`（时长/大小/音视频字幕流）
3. 生成拼接封面 → `meta/covers/`
4. 生成缩略图 → `meta/thumbs/`（供 `maxWidth=400` 用）
5. 下载演员头像 → `meta/actors/`（避免 Worker 直连 TMDB 不稳定）
6. 写 D1

### 5.3 自动触发链

```
同步完成 → notify job 自动触发扫描 → 扫描完成 → 自动部署 Worker
```

所以日常只需要跑同步；扫描和部署会自动接上。

---

## 6. 客户端接入

Emby 客户端（爆米花/Yamby/Hills 等）填写：

```
服务器地址：https://re.icefire000.eu.org
用户名/密码：网页端「用户管理」里创建的用户
```

网页管理后台：`https://re.icefire000.eu.org/`

---

## 7. 验证清单

部署完成后逐项确认：

```bash
# Worker 健康
curl https://re.icefire000.eu.org/emby/System/Ping

# D1 有数据
npx wrangler d1 execute rust-em-cf-db --remote \
  --command "SELECT type, count(*) n FROM items GROUP BY type"

# 媒体库列表（需先登录拿 token）
curl -H "X-Emby-Token: <token>" \
  "https://re.icefire000.eu.org/emby/Items?ParentId=root"
```

应该看到：`Movie` / `Series` / `Season` / `Episode` 等条目，媒体库列表 3 个 CollectionFolder。

---

## 8. 常见坑

| 现象 | 原因 / 处理 |
|---|---|
| 改了 `src/*.ts` 但线上没变 | 没重新部署：跑 `npm run deploy` 或一次扫描 workflow |
| 图片 404 | Worker Secret `GH_TOKEN` 失效，或图片没同步进仓库 |
| 演员头像空白 | `meta/actors/` 没生成：跑 `Generate thumbnails` workflow |
| 播放 502 | AList token 失效（115 `refresh_token 40140137`），需重新登录 AList |
| 同步不全 | 脚本失败重试 3 轮 + 清单 pending 自动重试；跑「增量同步」即可补 |
| 收藏/进度没生效 | D1 免费写入额度耗尽（10 万行/天），次日 UTC 0 点重置 |
| 媒体库 ID 变了 | 删除时记录了 path→id，同路径重建会复用旧 ID；改路径则会分配新 ID |
| 筛选多选为空 | 已修参数错位；若再出现检查 `GenreIds` 是否带 `l{库}_` 前缀 |

---

## 9. 本地开发

```bash
npm ci
npx wrangler d1 execute rust-em-cf-db --local --file=./schema.sql
npm run dev
```

访问 `http://127.0.0.1:8787`。

本地环境变量放 `.dev.vars`（不进 git）：

```
ADMIN_PASSWORD=...
GH_TOKEN=...
```

---

## 10. 目录结构速查

```
src/                  Worker 源码（index.ts 路由 / emby.ts API / db.ts 数据 / web.ts 管理页）
public/               管理页静态文件（index.html/app.js/style.css）
scripts/
  sync-openlist.mjs   AList /strm → 仓库 strm/
  scan-offline.mjs    扫描入库 + 生成 meta/covers/ meta/thumbs/ meta/actors
  covers.mjs          拼接封面
  thumbs.mjs          缩略图（400×600）
  actors.mjs          演员头像缓存
config/
  openlist.yml        AList 连接（私有）
  shards.txt          同步分片
  libraries.yml       媒体库初始定义
schema.sql            D1 表结构
migration_*.sql       历史迁移
strm/                 媒体镜像（.strm/.nfo/图片）
covers/ thumbs/ actors/  生成的图片
.github/workflows/
  sync-openlist.yml   同步
  scan.yml            扫描 + 部署
  thumbs.yml          缩略图 + 演员头像
```
