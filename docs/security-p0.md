# P0 安全改动说明

本分支收口「凭证泄漏 / 越权 / SSRF」三类问题，不动业务逻辑，不改表结构。
**行为变化**都写在下面，回滚见文末。

审查基线：`main` @ `9c0de8f`（2026-12-02 全量代码审查）。

---

## 1. 密码哈希：单轮 SHA-256 → PBKDF2-SHA256

**旧问题**：`sha256(password)`，无盐、单轮，同一密码哈希相同，可离线爆破。

**现在**（`src/util.ts`）
- `hashPassword()`：PBKDF2-SHA256 + 16 字节随机盐，存成 `pbkdf2$<iter>$<salt>$<hash>`。
- `verifyPassword()`：兼容旧的 64 位 hex，返回 `{ ok, needsUpgrade }`；常数时间比较。
- 迭代次数默认 **10,000**，可用 `PASSWORD_ITERATIONS` 上调（夹在 1,000–200,000）。

**为什么不是 100k**：Cloudflare Workers 免费版每次请求只有 10ms CPU，100k 轮 PBKDF2
（升级路径还要跑两次）= 直接 1102。付费版可以 `wrangler secret put PASSWORD_ITERATIONS` → `100000`。

**升级路径**（`src/db.ts` `authenticate`）
1. 按用户名查行（不再用 `WHERE password_hash = ?`，那种写法无法升级）；
2. `verifyPassword` 校验；
3. 通过且是旧格式 → 写回新哈希，`WHERE id = ? AND password_hash = ?` 带乐观锁。

**对现有用户无感**：旧密码照常登录，首次成功后自动升级。

## 2. 去掉 `admin/admin` 后门

**旧问题**：`sha256(env.ADMIN_PASSWORD || "admin")` —— secret 没配时静默建出 **admin/admin**。

**现在**：没有 `ADMIN_PASSWORD` 就不建账号；已有 admin 行不动（升级不会锁死现有部署）。

> ⚠️ 空 `users` 表的首次部署**必须**先 `npx wrangler secret put ADMIN_PASSWORD`。

## 3. token 校验不再写库

`userByToken` 以前查不到就 `DELETE FROM tokens` —— 伪造 token 也能逼 D1 写一次。现在读路径只读。

## 4. 图片接口：可枚举 → 按库鉴权

**旧问题**：`/Items/{id}/Images/*` 在鉴权之前处理，`id` 是自增整数 → 遍历 id 能拉全库海报
（含无权访问的库）。

**现在**（`src/index.ts`）
- 带 token：校验 item 所属库，无权返回 403；
- 不带 token：`IMG_AUTH` 决定 —— `warn`（**默认**）放行并在响应头打
  `X-Img-Auth: no-token`；`enforce` 返回 401；
- 不带 token 时**不调用** `requireUser`（它在 401 路径会写 `auth_log`，图片请求量大，
  不能变成写放大）。

**上线建议**：先 `warn` 观察一两天，`X-Img-Auth` 不再出现 `no-token` 后再切 `enforce`。

## 5. `/Library/VirtualFolders` 过滤无权库

以前任何登录用户都能拿到**全部**媒体库和真实存储路径（`Locations`）。现在按 `allowedLibs` 过滤。

## 6. 日志脱敏

- `/api/auth-log`、`/api/req-log` 响应在路由层统一打码：`token` / `Authorization` /
  `auth_hdr` 只留前 6 位，`query` 里的 `api_key` / `Pw` 打码成 `***`，并加 `Cache-Control: no-store`。
- `logRequest` 不再写 token 前 20 位和原始 query。

> **仍未根治（P1）**：`auth_log` 的**写入**在 `src/emby.ts`（存原始 Authorization 头；
> 密码允许从 query 传 `?Pw=` 并原样记录）。该文件 173KB，本分支不动。建议：
> ① 认证前把 `Pw`/`Password` 从 query 摘掉、只从 body 读；② 只记 token 的 sha256 前 16 位。
> 清理旧数据：
> ```sql
> DELETE FROM auth_log;
> DELETE FROM req_log WHERE query LIKE '%api_key=%' OR query LIKE '%Pw=%';
> ```

## 7. CORS：`*` → 同源 + 白名单

以前所有响应带 `Access-Control-Allow-Origin: *`，任何网页都能用用户浏览器里的 token 调 API。
现在只回同源或 `ALLOWED_ORIGINS` 内的 Origin；`Access-Control-Allow-Headers` 显式列出
`X-Emby-*` 全套（以前是 `*`），避免网页客户端预检失败。

- 原生 Emby 客户端不发 `Origin`，不受影响；
- 第三方网页客户端需要跨域：`wrangler secret put ALLOWED_ORIGINS` → `https://a.example,https://b.example`。

## 8. OpenList 驱动的 SSRF

`src/driveopenlist.ts`
- 首跳主机**必须**命中已配置实例（删掉「只有一个实例就谁都放行」的兜底）；
- 只允许 `http(s)`；拒绝回环 / 私有网段 / CGNAT / 链路本地（含 `169.254.169.254`）/ `.local` /
  `.internal` 等；
- `raw_url` 与跳转 `Location` 落地前同样校验，不合格宁可不播；
- token 刷新只合并 token 字段，不再整份数组覆盖（并发登录不再互相踩）。

## 9. OpenList 凭据链路（澄清）

**实际架构**（核查后确认）：

```
前端「设置 → OpenList 实例」填写地址/账号/密码
  → POST /api/drive/openlist/accounts（webOpenListAccounts）
  → D1 settings.openlist_accounts + drive_accounts(driver='openlist')
  → sync-openlist.yml 从 D1 读 credentials，注入 OPENLIST_URL/USER/PASSWORD
  → scripts/sync-openlist.mjs 同步到仓库 strm/openlist/<账号>/
```

115 / 139 同样走前端配置 → D1 `drive_accounts`（扫码授权 / POST authorization）。

`config/openlist.yml` **早已不是凭据来源**：脚本里的 `CFG` 读取只是兼容兜底，workflow
从不读它。旧版本曾在此文件提交明文账号密码（`url/username/password`），本分支已删除
并改写注释；历史提交里的旧密码建议直接作废。

> GitHub Secrets（`OPENLIST_URL` 等）现在也只是兼容兜底 —— 正常路径全部来自前端写入的 D1。

## 10. 顺手修的

- `dispatch()` 根路径白名单补齐 `Persons` / `Movies` / `Trailer` / `Sync` / `Search` /
  `UserViews` / `Branding` / `web`：这些路由 `handleEmby` 里有实现，但根路径进不来
  （只有 `/emby/*` 前缀才通），表现为 `/Persons/x`、`/Trailer/{id}/stream`、`/web/index.html` 全 404。
- `boolParam` 兼容 `True` / `1` / `yes`（以前只认字面量 `true`）。
- `libFilterClause` 列名改白名单；新增 `itemLibraryId()`。

---

## 配置项

| 变量 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `ADMIN_PASSWORD` | secret | — | **空库首次启动必需**；不再回落到 `admin` |
| `IMG_AUTH` | secret / var | `warn` | `warn` / `enforce` |
| `ALLOWED_ORIGINS` | secret / var | 空 | 逗号分隔的 Origin 白名单 |
| `PASSWORD_ITERATIONS` | secret / var | `10000` | PBKDF2 迭代次数，1000–200000 |

存储驱动（OpenList / 115 / 139）的凭据**不通过配置项或 Secrets**，而是在前端设置页配置，存 D1。

## 部署

```bash
npx wrangler deploy      # 或跑一次 scan workflow
```
改 `src/*.ts` **不会**自动部署（scan workflow 只在 `strm/**` 等路径触发）。

## 回滚

- **只回滚代码是不够的**：新哈希旧代码认不出，回滚后所有已升级用户都登不进去。
  必须同时执行：
  ```sql
  UPDATE users SET password_hash = '' WHERE password_hash LIKE 'pbkdf2$%';
  ```
  （代价：所有人重设一次密码。）
- 其余改动（CORS / 图片鉴权 / 日志脱敏 / SSRF）无数据影响，revert 即可。
- `config/openlist.yml` 只是非敏感过滤项，回滚与否都不影响凭据（凭据在 D1）。

## 已知遗留（P1）

- `src/web.ts` 的 `webCreateUser` / `webChangePassword` / `webEditUser` 还在用 `sha256()`
  写库 —— 能登录（走 legacy 分支并自动升级），但新建账号首次登录会做一次升级写。
  收口方式：这三处改用 `hashPassword()`。
- `src/emby.ts` 的 `auth_log` 写入侧（见 §6）。
