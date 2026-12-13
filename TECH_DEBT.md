# 技术债与「已评估但不做」清单

> 这份文档记录十一轮全量审计中**核实过、但刻意不做**的事项，避免未来重复评估或改回已修的坑。
> 每条包含：现象、为什么不做（收益/风险）、什么条件下应该重做。

最后更新：2026-12-13（十一轮）

---

## 一、结构性重构（收益低于风险，暂不做）

### 1. 拆分 `public/app.js`（2539 行单文件）

- **现状**：零构建直出，`app.js` 单文件承载登录/电影/剧集/演员/刮削/设置全部逻辑。
- **为什么不拆**：没有逻辑层自动化测试（只有 UI 基线），拆分后「点了没反应」这类 bug 只能靠肉眼发现；刚修完 60+ 处，拆分风险远大于收益。
- **什么条件下重做**：先给关键逻辑（播放代际、刮削删除、token 刷新）补单测，再按页面拆 ESM。

### 2. 合并三套 `esc` / `toast` / 弹层（app.js 与 scrape.js 各一份）

- **现状**：重复代码约 20 行。
- **为什么不合**：`app.js` 的 `openModal` 是全局单例 + Promise（`askConfirm` 依赖 onClose），`scrape.js` 的 `makeModal` 是局部函数配自定义点按派发，机制不同；合并容易引入「点了没反应」这种最难查的回归。
- **什么条件下重做**：同 #1，先补逻辑测试。

### 3. CSS specificity 大扫除 / `:where()` 降权

- **现状**：重复选择器约 30 组；4 级选择器只有 2 条（`.erow-sync .es-top .e-act .btn-*`）。
- **为什么不做**：这几条正是当初为修「同步行按钮被压到 32px、chips 盖住驱动名」写的，降权会让老 bug 复活；其余重复收益接近零。
- **什么条件下重做**：同等 UI 基线能覆盖这些交互后。

---

## 二、性能（已测量，判定不值得）

### 4. 图片缩放（方案 A 预生成 / 方案 B Worker WASM）

- **实测**：海报 245–268KB/张，首屏 5 张约 1.3MB；Worker/D1 本身不是瓶颈，手机到 CF 的 RTT 才是网络地板（静态文件首字节 ~0.66s）。
- **方案 B 已否决**：账号是 Workers **免费计划，CPU 上限 10ms/请求**；实测 native sharp 缩放 53–65ms，WASM 预估 150–500ms → 超限直接 `Error 1102`。且加 700KB 包体。
- **方案 A 可做但已决定不做**：Actions 构建时预生成 240px 缩略图（12KB，压到 1.2%），Worker 零开销；但要跑一次全量 + 改图片路径，仓库已有 `meta/thumbs/` 残留骨架。
- **什么条件下重做**：升级 Workers Paid（$5/月），或明确要求首屏流量优化。

### 5. 前端请求瀑布进一步优化

- **已做**：驱动账号计数 2 次合并为 1、列表加 30s 内存缓存（切页不重拉）、Emby 参数归一化不影响 `/api/*`。
- **剩余**：设置页仍有 3 次 `/api/drive/accounts`（被 `loadV115`/`loadD139`/`renderDriveAccounts` 分开调用），合并要重构三者分工，中风险、收益约 2 个 RTT，暂不做。

---

## 三、边缘功能（实测影响小，暂缓）

### 6. 列表里 Series/Season 的 `ChildCount` 恒 0（L1）

- **现象**：演员作品页/合集子项页里的剧集显示「0 季 0 集」，部分客户端据此不展开子项。
- **为什么不修**：实测这些出口基本是电影（0 本就正确），常规剧集列表已回填计数；修要碰多个 `itemDto` 出口，收益小风险中。
- **什么条件下重做**：有用户明确反馈某个客户端不展开剧集。

### 7. 搜索 LIKE 的 `%` / `_` 通配符未转义

- **现象**：`SearchTerm=%` 命中全库（LIKE 把 `%` 当通配）。
- **状态**：✅ **items.ts 两处搜索已修**（likeEsc + ESCAPE，实测 `%` 不再命中全库）；
  people.ts 的演员名匹配仍有同类问题（低频）。
- **什么条件下重做**：演员名含 `%`/`_` 出问题再修 people.ts。


### 7b. 账号改名只迁移库/同步配置，不迁移 `items.strm_path/strm_url`

- **现象**：面板「网盘驱动 → 改名」先改 `drive_accounts`，再搬仓库目录、改 `libraries.paths` 和 `sync_config`，
  但**不改 items 的 `strm_path/strm_url` 前缀**。改名后这些条目的图片代理与播放解析会因
  `libraryRootForPath` 前缀匹配失败而失效；若仓库迁移失败，还会形成「账号改了、目录没搬」的半迁移态。
- **为什么不修**：要批量 UPDATE items（千级行）+ 处理迁移失败回滚，属数据迁移，需停机窗口。
- **什么条件下重做**：用户实际要改账号名时——先备份 D1，分两步（先迁仓库成功再改账号表），再批量 UPDATE items。

### 7c. 图片缓存键不含 tag：换封面后 Worker 仍吐旧图

- **现象**：`ImageTags.Primary` 随海报路径 hash 变化（正确），客户端会带新 tag 重取；
  但 `embyImage` 的缓存键是 `id|type|index|user|thumbVer`，不含路径/tag，且强制 `max-age=604800`（7 天）。
  结果是服务端缓存吃掉客户端的失效信号，换图后 7 天内仍显示旧图。演员头像已用 thumbVer 解决同类问题。
- **为什么不修**：把路径 hash 纳入键会让每次重扫都产生新缓存条目（命中率下降），
  属「换图即时性 vs 缓存命中率」的取舍。
- **什么条件下重做**：用户明确抱怨换封面不生效——届时把图片路径 hash 加进 embyImage 缓存键即可（类似 thumbVer）。

### 7d. `sync_config` 读改写非原子

- **现象**：`webSyncDirsSave` 先 `readSyncConfig` → 合并 → 整份写回，两个标签页/管理员并发保存时后写覆盖先写。
- **为什么不修**：单管理员面板，并发保存概率极低。
- **什么条件下重做**：出现配置莫名丢失且确认是并发导致时，改用乐观锁或按行存储。

### 7e. 管理接口明文回显网盘凭据

- **现象**：`webDriveAccounts` 返回 `credentials` 原始 JSON（含 access_token/refresh_token/password），
  OpenList 列表返回明文 password。admin-only，但与「scrape 配置只回末4位」的承诺不一致。
- **为什么不修**：面板编辑账号需要原值，改成「留空表示不改」要重构整条编辑链，风险大。
- **什么条件下重做**：需要防 XSS 拖库时——参照 `api/scrape.ts` 的 configured/末4位模式，编辑留空不改。

### 7f. Sha1PW 认证不支持

- **现象**：Emby 协议有 `Sha1PW:true`（Pw 为 SHA1 hex），当前只读明文 `Pw` 当 PBKDF2 明文校验，收到哈希串必然 401。
- **为什么不修**：当前无客户端实际启用（`auth_log` 就是为排查这个留的），改密码校验链风险大于收益。
- **什么条件下重做**：`auth_log` 里出现带 Sha1PW 的失败登录时，按协议补 SHA1 口径校验。

### 7g. `people.ts` 等处 LIKE 通配符未转义

- **现象**：演员名含 `%`/`_` 时，参演数/作品列表匹配范围放大（items.ts 搜索两处已修，people.ts 未修）。
- **为什么不修**：这类演员名极罕见，修要覆盖多处 SQL 并加 ESCAPE。
- **什么条件下重做**：有演员名含通配符且数据错乱时。

### 7h. `AdditionalMediaInfo` 端点 404

- **现象**：`/Videos/{id}/AdditionalMediaInfo` 返回 404。
- **为什么不修**：多数客户端已有 PlaybackInfo，不调这个；404 可容忍。
- **什么条件下重做**：有客户端明确因它报错时，返回 `{MediaSources:[...], PlaySessionId}` 即可。

---

## 四、刻意设计（不是 bug，别改）

### 8. 播放路由在鉴权之前

- `/115/url/video`、`/139/url/video` 不校验登录 token。
- **原因**：strm 文件里写的播放 URL **不带 token**（第三方播放器如 Infuse/VLC 拿不到登录态），加 `requireUser` 会让所有播放 401。
- 缓存按 `pickcode+UA`（115 签名绑 UA）+ **acct**（多账号隔离）键控，已实测 302 到真实 CDN。

### 9. token 走 query（`api_key`）

- Emby 客户端既有约定，改动破坏兼容。面板自己的 API 用 `Authorization: Bearer`。

### 10. 读路径的 `default` 兜底

- `loadToken(env, account="default")` 在没有 default 账号时退回账号表第一个账号。
- **原因**：老 strm 没带 `acct` 参数，播放必须还能兜底。
- **注意**：**写路径**（授权/刷新）绝不能兜底 default——会造出幽灵账号；已有 `source-guard.selftest.mjs` 静态守卫钉住这条。

### 11. 306 处空 catch

- 绝大多数是「单源失败不阻塞」的刻意设计（图片失败给占位、旁挂失败继续），一刀切改报错会把小故障变成整页错误。

### 12. 踩坑注释（占 4%–18%）

- `playback.ts` 18%、`scan-offline.mjs` 16% 的注释多为「为什么不能改回简单写法」的记录（115 绑 UA、锁 TTL、删前复核、default 兜底等）。**不要删**——这几轮反复证明删了必复发。

---

## 五、架构约束（必须遵守）

| 铁律 | 现状 |
|---|---|
| 播放 302，不代理字节 | ✅ `embyStream` 全路径仅 302/403/404/502，实测 Location 为真实 CDN |
| 同步「两边各列一遍，多的删、少的补」 | ✅ `sync-engine.mjs` 真实列镜像目录、删前复核（18/18 自检） |
| 115 QPS 恒为 1 | ✅ 脚本令牌桶 + workflow 共用 `media-netdisk` 锁 + 直链缓存 |
| token 只从 D1 读、只由 Worker 刷新 | ✅ 脚本零处直连 refresh 接口；每 5 分钟 cron + 到期前 30 分钟刷 |
| 配置以面板为唯一写入口 | ✅ 运行态（delta 游标、刷新锁）由 Worker/Actions 自写，面板不参与 |

---

## 六、当前仍待人工操作

- **115 重新扫码授权**：`refresh_token` 已死，`/api/115/refresh` 返回「请重新扫码授权」。代码侧的根因（cron 节奏、default 兜底、账号串用、锁 TTL）都已修，但失效的 refresh_token 无法自救。
- 授权后验证三件事：`/api/115/refresh` 能刷 → `scrape --plan` 能列 115 路径 → 一个刷新周期后 cron 正常接管。
- 注意：当前所有 115 strm 播放都会 503（token 失效），139/OpenList 条目不受影响。

---

## 验证基线（改动前先跑）

```
npx tsc --noEmit
node scripts/test-all.mjs        # 11/11（含 source-guard / import-guard / scan-skip / sync-engine）
node scripts/ui/baseline.mjs     # 3 视口 × 6 页面
```
