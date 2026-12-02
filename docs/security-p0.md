# P0 安全改动说明

本分支收口的是「凭证泄漏 / 越权 / SSRF」三类问题，不动业务逻辑，不改数据表结构。
除特别说明外，**行为变化都写在这里**，回滚见文末。

关联审查：2026-12-02 对 `main`（`9c0de8f`）的全量代码审查。

---

## 1. 密码哈希：单轮 SHA-256 → PBKDF2-SHA256

**旧问题**：`sha256(password)`，无盐、单轮，`users` 表里同一密码哈希相同，可离线爆破。

**现在**（`src/util.ts`）
- `hashPassword()`：PBKDF2-SHA256、100,000 轮、16 字节随机盐，存成
  `pbkdf2$100000$<b64 salt>$<b64 hash>`。
- `verifyPassword()`：兼容旧的 64 位 hex，返回 `{ ok, needsUpgrade }`。
- 比较用常数时间实现（`equalBytes`）。

**升级路径**（`src/db.ts` `authenticate`）
1. 按用户名查行（不再用 `WHERE password_hash = ?`，那种写法没法升级）；
2. `verifyPassword` 校验；
3. 校验通过且是旧格式 → 顺手写回新哈希（`WHERE id = ? AND password_hash = ?`，带乐观锁，
   并发改密时不会覆盖）。

**对现有用户**：无感。旧密码照常登录，第一次登录成功后自动升级成新格式。

## 2. 去掉 `admin/admin` 后门

**旧问题**：`ensureAdmin` 用 `sha256(env.ADMIN_PASSWORD || "admin")` —— `ADMIN_PASSWORD`
没配时静默建出 **admin/admin**。

**现在**：没有 `ADMIN_PASSWORD` 就**不建账号**；已有 admin 行不动（升级不会锁死现有部署）。

> ⚠️ 首次部署（空 `users` 表）**必须**先 `npx wrangler secret put ADMIN_PASSWORD`。

## 3. token 校验不再写库

`userByToken` 以前在查不到时执行 `DELETE FROM tokens` —— 任何人拿伪造 token 发请求都能逼
D1 写一次。现在读路径只读。

## 4. 图片接口：可枚举 → 按库鉴权

**旧问题**：`/Items/{id}/Images/*` 在鉴权之前处理，`id` 是自增整数 → 遍历 id 能拉全库
海报（含无权访问的库）。

**现在**（`src/index.ts`）
- 带 token：按 `allowedLibs` 校验该 item 所属库，无权返回 403；
- 不带 token：由 `IMG_AUTH` 决定
  - `warn`（**默认**）：放行，响应头 `X-Img-Auth: no-token` 便于观察；
  - `enforce`：返回 401。
- 没带 token 时**不调用** `requireUser`（它在 401 路径会写 `auth_log`，图片请求量大，
  不能变成写放大）。

**上线建议**：先跑几天 `warn`，看 `X-Img-Auth` 是否还出现；`no-token` 消失后再切
`npx wrangler secret put IMG_AUTH` → `enforce`。

## 5. `/Library/VirtualFolders` 过滤无权库

以前任何登录用户都能拿到**全部**媒体库和它们的真实存储路径（`Locations`）。现在按
`allowedLibs` 过滤。

## 6. 日志脱敏

- `/api/auth-log`、`/api/req-log` 的响应在路由层统一打码：`token` / `Authorization` /
  `auth_hdr` 只留前 6 位，`query` 里的 `api_key` / `Pw` 等参数值打码。
- `logRequest` 不再把 token 前 20 位和原始 query 写库，改为打码后的 query + 4 位 token 前缀。

> **仍未根治（P1）**：`auth_log` 的**写入**在 `src/emby.ts`（存原始 Authorization 头；
> 密码可以从 query 传 `?Pw=` 并原样记录）。这个文件 173KB，本分支不动它。建议后续：
> ① 认证前把 `Pw`/`Password` 从 query 摘掉、只从 body 读；
> ② 只记 token 的 sha256 前 16 位。清理旧数据的 SQL：
> ```sql
> DELETE FROM auth_log;
> DELETE FROM req_log WHERE query LIKE '%api_key=%' OR query LIKE '%Pw=%';
> ```

## 7. CORS：`*` → 同源 + 白名单

以前所有响应都带 `Access-Control-Allow-Origin: *`，任何网页都能用用户浏览器里的 token
调 API。现在只回**同源**或 `ALLOWED_ORIGINS` 白名单内的 Origin。

- 原生 Emby 客户端不发 `Origin`，不受影响；
- 如果某个第三方网页客户端要跨域调用，加 secret：
  `npx wrangler secret put ALLOWED_ORIGINS` → `https://a.example,https://b.example`
  （或用 `[vars]` 写进 `wrangler.toml`）。

## 8. OpenList 驱动的 SSRF

`src/driveopenlist.ts`
- 首跳主机**必须**命中已配置实例（删掉「只有一个实例就谁都放行」的兜底）；
- 只允许 `http`/`https`；拒绝回环、私有网段、CGNAT、链路本地（含 `169.254.169.254`）、
  `.local` / `.internal` 等；
- `raw_url` 与跳转 `Location` 落地前同样校验，不合格宁可不播；
- token 刷新只合并 token 字段回 `settings`，不再整份数组覆盖（并发登录不再互相踩）。

## 9. `config/openlist.yml` 去凭据

明文 `username` / `password` 已移除，只留非敏感项。凭据来源改为 GitHub Secrets
（`OPENLIST_URL` / `OPENLIST_USER` / `OPENLIST_PASSWORD`）或前端「设置 → 同步」写入的
D1 记录。

> 历史提交里的旧密码仍然存在，**请直接作废那个密码**。

## 10. 顺手修的

- `dispatch()` 根路径白名单补齐 `Persons` / `Movies` / `Trailer` / `Sync` / `Search` /
  `UserViews` / `Branding` / `web`：这些路由在 `handleEmby` 里实现了，但根路径进不来
  （只有 `/emby/*` 前缀才通），表现为 `/Persons/x`、`/Trailer/{id}/stream`、
  `/web/index.html` 全部 404。
- `boolParam` 兼容 `True` / `1` / `yes`（以前只认字面量 `true`）。
- `libFilterClause` 的列名参数改白名单，堵住「将来有人传动态列名」的注入口。

---

## 配置项汇总

| 变量 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `ADMIN_PASSWORD` | secret | — | **空库首次启动必需**；不再回落到 `admin` |
| `IMG_AUTH` | secret / var | `warn` | `warn` / `enforce` |
| `ALLOWED_ORIGINS` | secret / var | 空 | 逗号分隔的 Origin 白名单 |

## 部署

```bash
npx wrangler deploy          # 或跑一次 scan workflow
```

改 `src/*.ts` **不会**自动部署（scan workflow 只在 `strm/**` 等路径触发）。

## 回滚

- 代码：`git revert` 本分支的提交即可，**不需要**回滚数据 —— 密码池是向前兼容的
  （新哈希旧代码认不出，所以回滚代码会让**所有已升级用户**登录失败）。
- 如果必须先回滚代码，同时执行：
  ```sql
  -- 让所有人重新走旧格式（旧代码只认 64 位 hex）
  -- 注意：这会要求所有人重设密码一次
  UPDATE users SET password_hash = '' WHERE password_hash LIKE 'pbkdf2$%';
  ```
- `config/openlist.yml`：加回三个字段可用，但**不要再提交真实密码**。
