# 刮削模块交接（2026-12-05）

## 当前状态
电影链路已验证通过；剧集链路基本通过；识别层「方括号堆叠文件名」已对齐（见下）。

## 已完成（均已提交 + 已部署）
- Emby API：季/剧不再带单集字段（MediaType 等）、容器用真实值（不再误判 mp4）、
  Formats 用扫描真实值、`Filters=IsNotFolder`/`IsFolder` 实现、
  剧+Recursive 递归返回集（修 Yamby「S?E3」）
- mediainfo.json：与 QMS 逐字段等价 + 17 个标准补充（DisplayTitle/BitDepth/帧率/
  字幕标记/默认轨/Formats/AudioSpatialFormat）；VideoRangeType 按标准枚举
  （DOVIWithHDR10 等）；音轨中文品牌名；字幕 Emby 短名（SRT/PGS/ASS）
- 刮削产出：strm 旁挂 nfo/mediainfo/poster/fanart/clearlogo；剧根 tvshow.nfo +
  poster/fanart/clearlogo + seasonNN-poster；季目录 `Season N`（不补零）+ season.nfo；
  集目录只放 strm/nfo/mediainfo/截图
- CI：publish 加 `git pull --rebase` 重试（之前 push 被拒导致 strm 全丢）
- 识别：剧集 12 条季集正则（QMS extract.go:307-322 完整移植）；电影不做季集识别；
  229 词噪声表；长词优先；TMDB include_adult/language；年份回退
- **方括号堆叠命名（本次修完，回归 28 条全过）**：`title.mjs`
  - 全角转半角（`toHalfWidth`）提到解析最前面，`【】（）《》｜－`+全角字母数字一次转完；
    《书名号》在转换前先取，否则 `《》→<>` 后抓不到
  - `splitTitle()`：按 `][` / `)(` / `}{`（≥3 次才切）分段，逐段去首尾括号；
    丢「组名/站点段」（GROUP_WORDS 一份常量，切段与开头剥离共用）和
    「纯英文数字短段」`/^[A-Za-z0-9.\-]{2,12}$/`（FRDS/WiKi/2160p/x264/BluRay）；
    例外保留：年份段、S01E01 这类季集标记、剧集里裸的 2-3 位集号
  - 年份「锁定」：切段里确认过的年份段直接采用，不再从标题里挖，1917 这类片名不被吃
  - 开头括号剥离收窄成「关键词组名」+「纯英文短词且后面有中文」，不再无脑剥任意 `[xxx]`
  - 结果：`[FRDS][寒战][2012][1080p][BluRay]` → 寒战/2012；
    `【字幕组】【沙丘2】【2024】【2160p】` → 沙丘2/2024；
    `[HDSky][流浪地球2][2023][2160p][HDR]` → 流浪地球2/2023
  - 已知残留：`[Group][Coco][2017]` 这种单段英文片名靠「丢掉首段后兜底」才拿到 Coco，
    两段纯英文（组名+片名，如 `[Group][The Batman]` 之外的多词也 OK）仍可能只留片名或回退原名

- **洗版命名对齐（本次做完）**：新增 `scripts/scrape/lib/naming.mjs`，整理时统一按模板改名
  - 默认模板（QMS 文档/frontend 口径，产物与 QMS 一致）：
    电影目录+文件 `{title} ({year})`；剧集目录 `{title} ({year})`、季 `Season N`、
    集文件 `{title} - {season_episode} - 第 {episode_number} 集`
  - 变量：title/year/original_title/code/num/studio/actors/tmdb_id/resolution/
    season_number/episode_number/season_episode/episode_name…
  - 回退（QMS 语义）：模板留空=默认模板；渲染为空→保留源名（目录：源目录名→视频名；文件：视频名）
  - 清理：空括号、`第 集` 残留、多余连字符都去掉；变量值里的 `/` 压成 `_`（不建多级目录）；
    全角`：`保留（与 QMS 产物同名）；`*?"<>|` 换 `_`
  - 旁挂文件跟集基名：`<集基名>.nfo` / `.jpg` / `-mediainfo.json`（Emby 认这套）；
    剧根 `tvshow.nfo`+`poster.jpg`/`fanart.jpg`/`clearlogo.png`+`seasonNN-poster.jpg`；
    电影 `<片名 (年份)>.nfo/-poster.jpg/-fanart.jpg/-mediainfo.json`+`clearlogo.png`
  - **按集展开**：剧集源目录是「整部剧/整季」时（`collectEpisodeVideos`），逐集解析季集号 →
    逐集移动+改名，各进 `Season N`；剧根 `tvshow.nfo`/图/季 NFO 整批只写一次
  - 面板：影视路径新增「目录/文件命名模板」+「按类型建二级目录」；
    后端归一化兼容面板字段名（`minSize`/`stills`/`secondary` → `minSizeMb`/`stillsMax`/`secondaryCategory`），
    之前这三项面板填了也不生效
  - **顺手修的两个安全问题**：`dry_run` 之前根本没拦住整理——预演会真移动/改名/上传/删空源目录；
    现在 `organizeOne`/`scrapeInPlace`/`cleanupEmptySource` 全部按 `DRY_RUN` 短路，只打印计划路径
  - 排查增强：源目录里找不到视频时，日志会带上目录实际内容（以前只有一句「文件夹里没有视频文件」）
- **补齐 QMS 的剩余机制（同日第二批）**
  - 元数据复用：抓取前先查 `scrape_items`（`driver + src_id`，默认 30 天内保鲜），
    命中就跳过 TMDB 搜索；`--force` / workflow 的 `force` 输入可强制重刮。
    顺带修 `meta_json` 被 2000 字截断（截断后 JSON 非法，缓存等于不存在）
  - 二级分类规则：`categoryRules`（面板「二级分类规则」）+ `parseCategoryRules`/`pickCategory`，
    按「流派 ID + 语言/国家」匹配，语义对齐 QMS `category_movie.go`/`category_tvshow.go`：
    两种条件都写要求同时命中，只写一种只看那种，`*` 或两边都留空 = 默认兜底分类。
    没配规则时退回旧行为（`genres[0]` / `actors[0]`）
  - TMDB 元数据新增 `genreIds` / `countries`（分类规则要用）
  - 模板兼容 QMS 新语法（Pongo2 的命名子集）：`{{title}}`、过滤器
    `|upper/lower/title/capfirst/trim/default:"x"/safe`、条件
    `{% if %}/{% elif %}/{% else %}/{% endif %}`（支持 `not`/`and`/`or`/`==`/`!=`、可嵌套）；
    `{% for %}` 整块跳过；不做 Pongo2 的 HTML 转义（`A&B` 保持原样）
  - `meta_json` 上限提到 100000 字（20KB 级元数据原来会截断成非法 JSON）
  - 自检扩到 80 条（+ 分类规则 8 条 + 季号 7 条 + 双花括号 1 条 + 预处理/《》 11 条 + 新语法 9 条）
- **识别 / 过滤 / 失败回退补齐（同日第四批）**
  - 识别 `{tmdbid-123}` / `[tmdbid=123]` / `【tmdb-123】`：`extractTmdbId()` 取出后从标题里删掉，
    抓取时按 ID 直查（`findTitleById`），省一次搜索且不会错配（对齐 QMS `ExtractTmdbId`）
  - 过滤修正：体积/扩展名/删除关键词原来只作用于「散落视频」，
    `片名 (年份)/xxx.mkv`、`剧名/Season N/xx.mkv` 这类目录型候选完全没过滤 —— 现在
    `collectEpisodeVideos` 与整理时的 `findVideos` 都会过一遍，被过滤掉的数量写进失败原因
  - 逐条状态机（对齐 QMS）：`scrape_items` 增 `failed_reason` / `attempts`
    （D1 已 ALTER，schema.sql 同步），状态 `scraped / moved / failed / no_match`；
    失败与无匹配累计 attempts，成功清零；仅整理模式重跑时超过 `--max-attempts`（默认 3）不再重试，
    `--force` 忽略上限
  - 自检 85 条
  - **已验证**：`findTitleById` 打真 TMDB（98357→破碎之城 2013、1399→权力的游戏 2011、
    不存在 ID→null 优雅返回）；状态机落 D1 实测
    `扫毒风暴 | failed | attempts:1 | 剧集文件夹里没有视频文件；目录内容…`、`戏台 | scraped | attempts:0`


  - 移植 `RemovePreExlucde` 的 `preExclucdePatterns`（实际 12 条）：`[公众号:xxx]`、`CCTV6-HD`、
    音频编码（`DDP5.1`/`TRUEHD7.1`/`MA5.1`）、`H.265`、`xxxxHD/xxxxPT`/`PTxxxx`、`24fps`、
    结尾 `日本/德国/英国/美国/韩国`、结尾「- 组名」
  - **顺序修正**：这批清洗提到「标题 (年份)」规范名判定之前，否则 `公众号:xxx 寒战 (2012)`
    会带标签直接命中 strict，标签永远洗不掉
  - 《》取值改成 QMS 的条件（extract.go:107）：只有其余部分洗不出标题时才用书名号内容，
    `沙丘2 《幕后花絮》 2024` 不会再被错认成「幕后花絮」
  - 注意：QMS 的正则写的是 `[\w{4, 10}HD]` 这类非标准写法（含空格、被当字面量），
    我们是按意图实现成 `\w{4,10}` 的

## 待办（按优先级）
1. **真实视频验一遍洗版**：往 `/测试/整理前/电视剧`（和/或 `电影`）放 2-3 个片子/集，
   跑 `scrape.yml kind=tv|movie dry_run=true` 看计划路径，再 `dry_run=false` 落盘核对：
   预期 `剧名 (年份)/Season N/剧名 - S01E01 - 第 1 集.mkv`
2. 剧集目录结构验收（`Season 3` / `season.nfo` / 剧根 `season03-poster.jpg` / `tvshow.nfo`）
3. 与 QMS 剩余差异（很小了）：
   - `clearlogo` 我们统一 `.png`（QMS 剧级写 `.jpg`，字节其实也是 png；Emby 两者都认）
   - QMS 新语法还差：`{% for %}` 循环、Pongo2 全量过滤器（命名基本用不到）
   - FanartTv 图源、影视的「过滤无头像演员」仍未做
   - QMS 有分类文件夹的「按分类建目录 + 每分类独立 fileId」，我们是单层目录名
4. QMS 新语法还差的：`{% for %}` 循环、Pongo2 全量过滤器（命名基本用不到）

## 关键约定
- 用户要求：**不要本机测试，直接改代码部署**；云端一律用 GitHub Actions 跑
- 用户要求：**以标准 Emby 为主**，QMS 只作行为参考（NFO/识别可抄，字段按 Emby 标准）
- 部署命令（普通 wrangler 会 fetch failed）：
  `node --no-network-family-autoselection --dns-result-order=ipv4first node_modules/wrangler/bin/wrangler.js deploy`
- 仓库推送用 Git Data API（Contents API 不稳定）
- 改了识别/命名必须跑自检：`node scripts/scrape/lib/selftest.mjs`（41 条，纯本地无网络）

## 测试环境
- 139 测试目录：`/测试/整理前|整理后/电影`、`/测试/整理前|整理后/电视剧`
- 参照：`/整理完成/...`（QMS 产出，用于逐字段对比）
- 云端触发：scrape.yml（inputs: kind=movie|tv, dry_run=false, limit）
             scan.yml（inputs: full=true）

## 预演验证（2026-12-05 晚）
- `kind=tv dry_run` → `//测试/整理前/电视剧` 的 2 个剧目**目录里已经没有视频文件**：
  `权力的游戏前传：龙族/` = `Season 01/`(空) + `Season 3/`(7 项 nfo/jpg/mediainfo) + 剧根图；
  `扫毒风暴/` = `Season 1/`(94 项 nfo/jpg/mediainfo)。都是 QMS 整理后剩下的刮削残留。
  → 方括号识别、逐集整理、模板命名都**还没在真实视频上跑过**，需要往源目录放样片
- `kind=movie dry_run` → `//测试/整理前/电影` 目录为空（0 视频 / 0 子目录）
- 预演确认 dry_run 是纯只读：日志只有「预演（dry_run 不动网盘）：<目标路径>」
- 排查增强：剧集目录找不到视频时逐层打印「层名: N 项（前 6 个名字）」，一眼看出哪层空
- 元数据复用已验证：第二次预演日志出现「复用库内元数据（30 天内，--force 可强制重查）」
- 部署：面板/Worker 走 `scan.yml`（push 不会自动触发，`workflow_dispatch` full=false 即可）；
  线上 `scrape.js` 已含 `folderTemplate`/`fileTemplate`/`secondary`/`categoryRules` 四项

## 真实数据自测（2026-12-06 凌晨）
用户授权在 139 测试目录造样例自测，工具是 `scripts/scrape/devtest.mjs` +
`devtest.yml`（seed / status / clean [--dest]），只在 `//测试/整理前|整理后/{电影,电视剧}` 里动。

跑法：`devtest seed` → `scrape.yml kind=movie|tv dry_run=true` → `dry_run=false` → 核对，
验完 `devtest clean --dest` 清场。

### 实测通过
- 电影：`[FRDS][寒战][2012][1080p][BluRay].mkv`→`寒战 (2012)/寒战 (2012).mkv`；
  `【字幕组】【沙丘2】【2024】【2160p】.mkv`→`沙丘2 (2024)/…`；普通命名也对；
  旁挂 `.nfo/-poster/-fanart/-clearlogo` 名字正确，3/3 命中 TMDB
- 剧集：`龙族 (2022)/` 逐集展开 → `Season 1/龙族 - S01E01 - 第 1 集.mkv`、`S01E02`、
  `season3/03.mkv` → `Season 3/龙族 - S03E03 - 第 3 集.mkv`（季号从目录推断）；
  剧根 `tvshow.nfo/poster/fanart/clearlogo` 只写一次、每季 `seasonNN-poster + season.nfo`；
  重复来源命中「目标已存在…跳过移动/改名（复用已有文件）」
- 状态机：D1 里 `failed + attempts:1 + 失败原因` 实测可见

### 追更行为（2026-12-06 验证）
- **旁挂文件改成「已存在即跳过」**：每个目录列一次，`tvshow.nfo / poster.jpg / fanart.jpg /
  clearlogo.png / seasonNN-poster.jpg / season.nfo / 集 .nfo+.jpg+-mediainfo` 只要目标已有就跳过，
  日志打「已存在，跳过：xxx」
- 实测追更（新增 S01E04）：
  ```
  → 视频改名：龙族 S01E04.mkv → 龙族 - S01E04 - 第 4 集.mkv
   · 已存在，跳过：tvshow.nfo / poster.jpg / fanart.jpg / clearlogo.png
   · 已存在，跳过：season01-poster.jpg / season.nfo
   → 第 S01E04 集：✓ 龙族 (2022)/Season 1（已上传 …E04.nfo …E04.jpg + strm）
  ```
  旧集（E01/E02/E03）完全没动，重复来源命中「目标已存在…跳过（复用）」
- 新季才会写 `season02-poster.jpg` + `Season 2/season.nfo`（因为目标没有）
- 注意：`--force` 目前不重写已存在的旁挂文件；要重写得先删目标文件再跑

### 本轮实录并修掉的 4 个 bug
1. **strm 用源文件名**：`withDrive` 的 listCache 在 rename/upload 后没失效，
   strm 会写成 `寒战2 (2016) 1080p BluRay x264.strm`（改名前的名字）→ 已修
2. **剧根图换季后重传失败**：剧根文件与季级文件共用一个去重 key，第二季时重传
   `poster.jpg/tvshow.nfo` 撞 139 同名 → 静默失败；现在剧根 key / 季 key 分开
3. **剧集掉进电影分支**：季已写过时 `else if` 落到电影逻辑，往季目录写了
   `剧名 - S01E02 - 第 2 集-poster.jpg` → 条件改成 `kind !== 'tv'`
4. **null mediainfo**：`JSON.stringify(null)` = `"null"`，探测失败仍写了个内容为 null 的文件 → 已修
另：139 一次网络抖动（`fetch failed`）会把整个 kind 跳过 —— limiter 网络重试 3→5 次、
退避 2s→3s，d139 内层 6→8 次。

## 全流程复查（2026-12-06 上午，电影 + 剧集常用场景）
### 能跑通的
| 场景 | 电影 | 剧集 |
| --- | --- | --- |
| 规范名 `片名 (年份).mkv` | ✅ | ✅ `剧名 - S01E02 - 第 2 集.mkv` |
| 方括号堆叠 / 全角命名 | ✅ 实测 | ✅ 实测 |
| 片/剧文件夹形式 | ✅ 目录型候选也过过滤 | ✅ 逐集展开（实测） |
| 外挂字幕 | ✅ 实测 `.chs.srt` | ✅ 实测 `.chs.ass` |
| 目标已存在同名 | ✅ 跳过复用 | ✅ 跳过复用 |
| 追更（新增集） | — | ✅ 只动新集，剧根/季级「已存在，跳过」 |
| 裸集号 + 季目录 | — | ✅ `season3/03.mkv` → `Season 3/S03E03` |
| 文件带 `{tmdbid-123}` | ✅ 直查（单测） | ✅ |
| 过滤（体积/扩展名/关键词） | ✅ 含目录型候选 | ✅ 含逐集 |
| 失败态（原因 + 重试次数） | ✅ D1 可见 | ✅ |

### 迁移/重名场景（已处理 1、2）
1. ✅ **旧库 `Season 01` vs `Season 1`**：新增 `ensureDirSmart()`，建季目录前按**季号**匹配已有目录
   （`Season 3` / `Season 03` / `season 3` 等价），有就复用并打日志「复用已有季目录：Season 01（模板名 Season 1）」
2. ✅ **剧/片目录名变体**：同样复用 —— 标题一致且年份相容（对方没年份也算）就沿用，
   日志「复用已有剧目录：龙族（模板名 龙族 (2022)）」
   - 实测：目标预置 `龙族/Season 01`（旧库形态）→ 集直接落进 `龙族/Season 01/`，
     strm 路径也用实际目录名（顺带修了 destParts 把模板名+实际名都拼进去的 bug）
3. ⚠️ 同片多版本（1080p/4K 两个文件）：第二个命中「目标已存在」→ 留在源反复扫描，未做多版本命名
   —— 这是 QMS 也没解决的口径问题，等你的库真出现多版本再定策略（Emby 多版本要 `片名 (年份) - 1080p.mkv` 这种）
4. ⚠️ 季海报 `seasonNN-poster`：如果复用到了旧库的 `Season 01`，季海报仍写 `season01-poster.jpg`
   （补零）—— 与季目录名风格不一致，但 Emby 按季号认，不影响识别
5. 清场工具 `devtest prune`：删「剧根本不该有的集级文件 / 带剧名前缀的图·mediainfo」和空季目录；
   只动 `//测试/整理后/电视剧`，非空季目录一律保留（日志会打「非空（46 项），保留」）

### 运行方式（重要）
- **本机可以直跑**，不需要 GitHub Actions：
  `CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID` 从 `~/.dsh/.env` 取，
  139 凭据由脚本自己从 D1 `drive_accounts` 读：
  `node scripts/scrape/run.mjs --kind=movie|tv --no-dry-run --limit=N`
  （本机没有 ffprobe，mediainfo 会跳过；strm 会写到本地仓库，验完记得删）
- **GitHub artifact 配额曾被我跑爆**（`strm/**` 600MB/次 ×十几次）。已修：
  scrape 只打包 `git status` 里变更的文件、retention 30→3、artifact 步骤全部 `continue-on-error`
  （配额每 6-12 小时才重算，期间不影响刮削，只是 publish 拿不到 strm 变更）

## 仓库目录布局统一（2026-12-06）
### 之前写死在哪（全部清单）
| 位置 | 写死的东西 |
| --- | --- |
| `scripts/scan-offline.mjs` | `ROOT/strm`（STRM_ROOT/MEDIA_ROOT）、`ROOT/meta/covers`；预告片回填时手拼 `strm/${parentRel}/` |
| `scripts/thumbs.mjs` | `ROOT/strm`、`meta/covers`、`meta/thumbs`（且 ROOT 用 `process.cwd()`） |
| `scripts/actors.mjs`、`migrate-actor-names.mjs` | `ROOT/strm`、`meta/actors` |
| `scripts/sync-115/139/openlist.mjs` | `ROOT/strm/<驱动>/<账号>` |
| `scripts/upload-onedrive.mjs`（已不在工作流里） | `ROOT/strm` |
| `scripts/scrape/run.mjs` | `ROOT/strm/<驱动>/<账号>[/剧名]`、`meta/scrape/preview` |
| `src/web.ts`（9 处） | `strm/` 前缀拼 D1 的 `libraries.path`/`paths`、仓库目录改名、目录浏览 |
| `src/driveaccounts.ts` | `strm/<驱动>/` 前缀解出账号名 |
| `src/emby/images.ts` | `meta/covers/<id>.jpg` |
| `src/emby/shared.ts` | `meta/thumbs/<key>.jpg` |
| `.github/workflows/*.yml` | `paths:` 过滤器（`strm/**`、`meta/covers/**`、`meta/thumbs/**`） |

### 现在
- **Node 侧唯一入口**：`scripts/lib/paths.mjs` → `LAYOUT` / `strmPrefix` / `strmAbs()` / `coversAbs()` /
  `thumbsAbs()` / `scrapeAbs()` / `actorsAbs()` / `repoRel()` / `toStrmRel()`
- **Worker 侧唯一入口**：`src/layout.ts` → `STRM_DIR` / `COVERS_DIR` / `THUMBS_DIR` /
  `strmPath()` / `coversPath()` / `thumbsPath()` / `isStrmPath()` / `stripStrm()`
- 上面清单里的脚本和 Worker 代码都已经改成走这两个模块，默认值不变（`strm` / `meta/covers` / `meta/thumbs` / `meta/scrape` / `meta/actors`）

### 换目录时还要动 3 个地方（代码之外）
1. `paths.mjs` + `layout.ts` 里的默认值，或给脚本设 `STRM_DIR` / `COVERS_DIR` / `THUMBS_DIR` 等环境变量
2. `.github/workflows/` 里 `on.push.paths` 的过滤（`strm/**` 等）—— GitHub 不支持在 `paths:` 用变量，只能改文本
3. D1 里的存量值（路径带前缀，改前缀要迁移）：
   ```sql
   UPDATE items SET strm_path = replace(strm_path, 'strm/', 'media/') WHERE strm_path LIKE 'strm/%';
   UPDATE libraries SET path = replace(path, 'strm/', 'media/'), paths = replace(paths, 'strm/', 'media/');
   ```

### 顺带
- `scan-offline.mjs` 新增 `--dry`：只扫描不写库（换布局后自检用，本地跑过：路径解析正常、条目数 2 条待写）

## 媒体库树抽象（2026-12-06，OneDrive 直连写入）
- `scripts/lib/tree.mjs`：同一套 `list/read/write/exists/remove/mkdir/stat`，两个后端
  - `repo`：根 = `LAYOUT.strm`（`STRM_DIR` 可覆盖），fs 实现
  - `onedrive`：根 = `ONEDRIVE_DEST`（面板里选的路径），Graph 应用权限；逐级建目录、token 内存缓存、PUT 覆盖写
  - `openTree()` 默认按 `LIBRARY_TARGET` 环境变量选后端（Actions 里由 `apply-layout-env.mjs` 注入）
- **刮削写入已接**：`scrape/run.mjs` 的 `writeStrmFile` / `writeShowArt` 改为走媒体树（异步），
  仓库后端行为完全不变，`LIBRARY_TARGET=onedrive` 时 strm 与图直接写 OneDrive
- **验证**：
  - `node scripts/lib/tree-selftest.mjs`（repo 后端，本地 8 项通过）
  - `.github/workflows/odtest.yml` + `scripts/lib/tree-odtest.mjs`：**真实 OneDrive 往返 8 项全过**
    （写/读/stat/list 两层/覆盖写/删除/exists），跑完自动清理 `_odtest/probe_*`
- **扫描已改到媒体树上（2026-12-06 下午）**：`scan-offline.mjs` 不再直接 fs 遍历
  - 远端（onedrive）先建一份索引：`dirs: Map<相对路径, 条目[]>` + `texts: Map<相对路径, strm/nfo/json/字幕 内容>`
  - 原逻辑只换 I/O：`readTextSync()` / `dirEntriesSync()` / `dirExistsSync()`，repo 后端仍走 fs
  - 回归：本地造 `strm/__scan_test__/电影/寒战 (2012)/{strm,nfo,poster}` + 临时库，
    `--dry` 改造前后都是「1 个条目 / 3 条语句」，一致；验完已删临时库和样例
- **图片链路已补（2026-12-06 傍晚）**
  - `src/graph.ts`：Graph 最小封装（凭据/token/列目录/取字节/驱动器信息），`syncroot.ts` 与 emby 共用
  - `githubRaw()`：仓库 404 时按同一相对路径去 OneDrive 取（`GET /root:/<odPath>/<rel>:/content`），
    并写回边缘缓存 → Emby 端图片在 OneDrive 根下自动兜底
  - 新路由 `GET /api/media?p=<仓库内相对路径>`：只放行图片扩展名、禁 `..`，仓库优先、OneDrive 兜底；
    **顺便修好了面板海报**（之前 `items.poster` 存的是 `strm/...`，前台当 URL 用会 404）
  - `webItems` 返回前把 `poster/fanart/logo_path/thumb_path/banner_path` 改写成 `/api/media?p=…`
- `sync-openlist.mjs` 的媒体写入/读取已走媒体树（`writeMedia` / `readMediaText`）；
  状态文件（manifest/dir-cache/mtime）仍留本地，属于构建缓存
- **还没做**：
  1. `sync-115.mjs` / `sync-139.mjs` 的媒体写入（目前只写本地状态文件，媒体走 openlist 那条）
  2. OneDrive 根的真实扫描还没跑过（本地无凭据，可用 `odtest.yml` 的凭据在 Actions 里验）

## 云盘镜像已下线（2026-12-06）
- 删除 `gdrive-mirror.yml`（Google Drive）与 `onedrive-mirror.yml`（OneDrive）两个工作流，
  连同 `scripts/upload-gdrive.mjs`；`scripts/upload-onedrive.mjs` 保留但不再有工作流调用
- **后果**：目前「媒体库根 = OneDrive」只有配置与目录浏览，没有写入通道（以前靠镜像工作流）。
  要真用 OneDrive 当根，需要让写入侧（scrape 生成 strm / sync 下载）直连 Graph 写入，
  而不是再走一遍镜像。这块等确认后再做。

## 媒体库根目录（设置 → 同步，2026-12-06）
- 新增 `src/syncroot.ts`：
  - `library_root` 配置 `{ target: 'repo'|'onedrive', repoDir: 'strm', odPath: '' }`
  - OneDrive 走 Graph 应用权限（`onedrive_account` 存 D1：tenant/clientId/clientSecret/user，只写不回显），token 内存缓存
  - 目录浏览：仓库走 GitHub contents API，OneDrive 走 `root:/path:/children`
- 接口：`GET/POST /api/library-root`、`GET /api/library-root/browse?target=repo|onedrive&path=`、
  `POST /api/onedrive/credentials`、`POST /api/onedrive/test`
- 前端「同步」卡片：位置下拉（默认仓库根目录 / OneDrive）+ 路径框 + 「选择…」逐层选目录弹窗
  （面包屑、进子目录、上一级、选定当前目录）+ OneDrive 四项凭据与测试连接
- **注意**：这一轮只做了「配置 + 浏览 + 保存」；**脚本还没消费这个设置**（scan-offline/thumbs/
  upload-onedrive 仍按环境变量和默认值跑）。要让「媒体库根 = OneDrive」真正生效，需要先定语义：
  是「仓库仍是构建产物，OneDrive 只是发布目标」，还是「媒体库树直接放 OneDrive（扫描要改走 Graph）」

## 识别 + 命名回归用例（改 title.mjs / naming.mjs 后必须跑）

首选：`node scripts/scrape/lib/selftest.mjs`（下面这段是等价的手工版，内容已并入脚本）

```js
const { parseName } = await import('./scripts/scrape/lib/title.mjs');
// 电影：不做季集识别，片名数字不能被吃
['1917.mkv','2012.mkv','沙丘2.mkv','流浪地球2.mkv','10 Cloverfield Lane.mkv',
 '寒战 (2012).mkv','寒战 (2012) 1080p BluRay x264 DTS-HD MA 5.1.mkv',
 '沙丘2 2024 2160p UHD HDR10 DDP5.1.mkv','第二十条 2024 4K HDR10 国语中字.mkv',
 '[FRDS][寒战][2012][1080p][BluRay].mkv','【字幕组】【沙丘2】【2024】【2160p】.mkv',
 '[FRDS] 寒战 (2012).mkv','[HDSky][流浪地球2][2023][2160p][HDR].mkv','【人人影视】沙丘2.2024.4K.HDR.mp4',
 '[Group][Coco][2017][1080p][BluRay].mkv','寒战(2012)(1080p)(BluRay)(x264).mkv',
 '（飘花）（寒战）（2012）（1080p）.mkv']
 .forEach(c => console.log(c, parseName(c,{kind:'movie'})));
// 剧集：12 条季集正则
['龙族_S03E03_4K_HDR.mkv','[字幕组] 龙族 - 03 [1080p].mkv','龙族 第3季 第3集.mkv',
 '龙族 Season 3 Episode 3.mkv','龙族 3x03.mkv','龙族 03.mkv',
 'House.of.the.Dragon.S03E03.mkv','[字幕组][龙族][03][1080p].mkv',
 '【字幕组】【龙族】【S03E03】【2160p】.mkv','[FRDS][龙族][2019][S03E03][1080p][BluRay].mkv',
 '【人人影视】【龙族】【第3季】【第3集】【2160p】.mkv']
 .forEach(c => console.log(c, parseName(c,{kind:'tv'})));
```
期望：电影 title 不含季集数字/组名/站名、year 正确；剧集 S/E 正确、title 不含方括号。
（2026-12-05 全 28 条通过：电影 `[FRDS][寒战][2012][1080p][BluRay]`→寒战/2012、
`【字幕组】【沙丘2】【2024】【2160p】`→沙丘2/2024；剧集 `[FRDS][龙族][2019][S03E03][1080p][BluRay]`
→龙族/2019/S3E3、`【人人影视】【龙族】【第3季】【第3集】【2160p】`→龙族/第3季第3集。）

## 媒体库根 / 目录浏览（2026-12-06 晚，第二轮）
- **`/api/library-root/browse` 支持 `driver`**（旧参数 `target` 仍兼容）：
  `repo` / `onedrive` / `139`（盘内相对路径，和 `tree-139.mjs` 的 rel 口径一致，列目录约 1 秒/次）；
  `115` / `OpenList` 直接返回「还不能当媒体库根」——媒体树只有三个后端，**不要静默回落到仓库**，
  否则面板会拿仓库路径去填网盘根
- 面板两处选择器都按 `driver` 走：设置→同步的「媒体库根目录」、刮削路径里的「媒体库根路径」；
  `139` 能逐层选，下拉里没有的后端会动态补一项，不会再出现「配置是 139、界面显示仓库」
- `libraryRootMkdir` 认 `driver`：139 没有建目录接口（Worker 侧没接 `mkdir`），明说去 139 客户端建
- **`tree-139.mjs` 凭据改成 D1 兜底**：原来只认 `V139_AUTHORIZATION`，而 Actions 里根本没这个
  secret（139 凭据都在 D1 `drive_accounts`）→ 现在先读环境变量，没有就按 `account` 查 D1，
  两个都没有才报错
- **`openTreeAsync({ index: false })`**：139 的 `dirId` 是懒解析的，只写的场景（同步/刮削落盘）
  不必先 BFS 建整棵索引；`sync-115/139/openlist` 三处 `writeMedia*` 已从同步 `openTree()` 切到
  `openTreeAsync({index:false})`，139 当根时不会因为 `openTree()` 直接抛错
- **`probe` / `probe_clean` 修好**：`od-probe.mjs`、`od-clean-test.mjs` 之前读旧字段 `target/odPath`，
  而配置现在是 `{backend:'onedrive',root:'strmcf'}` → 改读 `backend/root`（保留旧字段兼容），
  并显式设 `MEDIA_BACKEND/MEDIA_ROOT`，不再靠全局 `ONEDRIVE_DEST`
- 前端版本号 `app.js?v=20261206i` / `scrape.js?v=20261206i`（scrape.js 以前不带版本，改了会被缓存）
- **已部署**：`a862b2d`（Actions run 47649179709 成功，线上面板已是 `app.js?v=20261206i`）；
  线上 `library_root = {backend:"onedrive", root:"strmcf"}`，139 只是同步源
- 本机 `wrangler deploy` 两次都报 `The request to Cloudflare's API timed out`（这台机器到 CF 的链路不稳），
  以后统一走 scan.yml 的 `workflow_dispatch`（full=false，约 1 分钟，末尾自带 wrangler deploy）

## 密钥明文显示（2026-12-07）
- 用户要求：前端明文显示所有 API 密钥。已按管理员权限放开（接口都要求 `requireAdmin`）：
  - `GET /api/library-root` 现在返回 `onedriveTenant / onedriveClientId / onedriveClientSecret`
  - `GET /api/drive/openlist/accounts` 返回 `password`（token 仍不回，它是会话令牌）
  - `GET /api/drive/accounts` 返回每个账号的 `credentials`（115 access_token / 139 authorization 等）
  - `GET /api/scrape/config` 改为管理员接口，`sources[*].key` 明文返回
- 面板：
  - 网盘驱动 → OneDrive 四项回填明文，Client Secret 改成 text 输入框
  - 网盘驱动 → 115 / 139 账号行新增「密钥」按钮：弹窗显示 credentials JSON（一键复制）
  - 网盘驱动 → OpenList 行直接显示密码，编辑弹窗密码明文预填
  - 刮削 → 数据源卡片显示 `TMDB ✓ <key>`；「配置数据源」输入框也是明文
- 安全取舍：这些值现在会随页面/接口返回，务必只在 HTTPS + 自己登录的面板里看；
  截图/分享面板时注意遮一下。token（115/139/OpenList 会话）没有放前端，只放凭据本体。

## 同步工作流修错（2026-12-06 深夜，第十一轮）
- 用户手动跑 `Sync openlist strm`（run 47668723620）在 **prepare** 就挂了：
  `Load layout from D1` 这一步排在 `actions/checkout` **前面**，仓库还没拉下来 →
  `node scripts/lib/apply-layout-env.mjs` 报 `MODULE_NOT_FOUND`
- 已把所有工作流里 checkout 调到 layout 之前（sync-openlist 的 4 个 job 都核对过，
  odsync / scan / scrape 本来顺序就是对的）
- 注意：`Sync openlist strm` 只有 `workflow_dispatch`，push 不会触发；改完要手动再跑一次
- 已部署：`4f...`（只改 workflow，不需要 wrangler 部署；下次跑 sync 生效）

## 同步目录改成「+ 添加 / 删除」列表（2026-12-06 晚，第十轮）
- 不再把注册表里所有驱动铺出来：列表只显示**已添加**的「驱动 + 账号」，空态提示去「+ 添加」
- 「+ 添加」弹窗只列**有同步器、且还没加过**的账号（来源是「网盘驱动」里的授权账号）；
  每行操作为「选目录 / 删除」
- 顺带修掉一个隐患：保存同步目录时原来会按**位置**检测账号改名并自动搬仓库目录 ——
  现在列表里账号固定，删一行会被误判成改名（把 A 的目录搬到 B）。已移除这段自动迁移；
  改名请去「网盘驱动」里操作（那套走 renameAccount + migrateRepoAccount）
- 已部署：见下条提交

## 同步目录与「网盘驱动」对齐（2026-12-06 晚，第九轮）
- 之前注册表只有 v115/v139/openlist，用户看到"还是那三个" 是对的
- 现在 `SYNC_DRIVERS` 与「网盘驱动」模块一致：
  `onedrive / v115 / v139 / openlist / gdrive / dropbox`
- 没有同步器的驱动（onedrive、gdrive、dropbox）在面板里显示「未接入同步器」，
  不会出现账号选择；有同步器的三家照旧按账号选目录
- 新增一个能同步的盘 = 注册表把 `syncer` 打开 + 写同步脚本/工作流 job
- 已部署：`1bc72ff`，面板 `app.js?v=20261206t`

## 媒体库添加改成「直接从盘根选」（2026-12-06 晚，第八轮）
- 弹窗只剩：名称 / 类型 / **驱动** / **账号** / **目录多选**；删掉了「根目录」和「相对根的目录」两个字段
- 存的是**盘内完整路径**（`libraries.root` 固定空字符串），目录浏览从盘根开始逐层展开
- OneDrive 支持空根 = 盘根：`tree.mjs` 的 onedrive 后端不再因为根为空报错；
  `/api/library-root/browse` 加了 `abs=1`（显式传 driver 时 path 就是盘内完整路径，不回落到全局根）
- 扫描前缀变成 `<驱动>/<账号>`（不再含根），`items.strm_path = strm/<驱动>/<账号>/<目录>/<相对路径>`
- **踩了一个坑并修好**：远端索引原来从树根走全盘，库绑到盘根时会把整个 OpenList 走一遍 ——
  线上 scan 因此卡住 7 分钟，已取消该 run 并删掉临时库；现在 `buildRemoteIndex(roots)` 只走库自己的目录，
  另删掉了跑前那次冗余的全局预索引
- **验证**：本地 `--dry` 用临时 openlist 库（目录 `onedrive/ice`）跑通：
  索引 16 目录 / 7 文件 / 6 文本（93.5s，QPS 慢），扫出 3 条，待写语句 45 条（未执行）；
  线上 `/api/media` 用同一临时库取图 → 200 / 66140B。验证后 `libraries`、`items` 都已清回 0 行
- 已部署：`a9ed3e1`，面板 `app.js?v=20261206s`

## 媒体库按驱动绑定（阶段一：选驱动 + 存储 + 按库扫描）
- `libraries` 加三列：`driver / account / root`（空 = 继承全局媒体库根）；线上已 `ALTER`，表原本是空的
- `POST /api/libraries` / `PUT /api/libraries/:id` 接受并保存这三个字段（`LIB_DRIVERS = onedrive/139/openlist`，
  115 的媒体树还没实现，暂不放进来）；`GET /api/libraries` 一并返回，编辑弹窗能回填
- 面板「添加/编辑媒体库」：驱动下拉（继承全局 / OneDrive / 139 / OpenList）+ 账号下拉（按驱动取
  `/api/drive/accounts`）+ 「根目录」（逐层选，`/api/library-root/browse?driver=`）+ 目录多选（相对该根）；
  OneDrive 必须选根
- 路径口径：`libraries.paths` 存**相对库根**的目录；`libraries.path` 带 `<驱动>/<账号>/<根>` 前缀
- 扫描：`scan-offline.mjs` 每条库先 `activateLibrary(lib)` —— 按库的 driver/account/root 用
  `openTreeAsync({env})` 开对应媒体树（同一组合缓存，索引只建一次），并把绝对命名空间加成
  前缀，`items.strm_path` 自然变成 `strm/<驱动>/<账号>/<根>/<相对路径>`
- **取图按库路由（阶段二，已完成）**：`githubRaw` 先查 `libraries` 里「绑定了驱动」的行，
  取最长前缀匹配，再按驱动取字节：
  - `onedrive` → `graphBytes(root, rel)`
  - `openlist` → `driveopenlist.fileBytes(root/rel)`（**实测**：`strm/openlist/CF-openlist/onedrive/ice/ddd.txt`
    → 200 `text/plain` 2B；同目录缺文件 → null/404）
  - `139` → `drive139.pathToId → directById` 后 fetch
  - 取不到就落回全局媒体库根的老逻辑（保证继承全局的库行为不变）
- **线上端到端验证**：临时插入一条 `openlist` 库（root=`github/meta/covers`），请求
  `/api/media?p=strm/openlist/CF-openlist/github/meta/covers/boxset_….jpg` → **200 image/jpeg 66140B**；
  验证后已删除（`libraries` 回到 0 行）
- 仍没做：115 当媒体树（列表/取文件都要 pickcode，最后再接）；库里没有绑定驱动的行仍走全局
  （onedrive / 139 两个分支只做了代码路径检查，没有端到端造数据）
- 已部署：`694ba42`（面板 `app.js?v=20261206r`）

## 同步目录不再写死驱动（2026-12-06 晚，第六轮）
- `src/web.ts` 新增 `SYNC_DRIVERS` 注册表（`key/label/driver/browse/syncer`）：
  面板分组、账号归属、目录保存都按它来；`sync_config` 从固定三键改成 `Record<string, SyncAccount[]>`
  （配置里出现什么键就认什么键，保存也不限定三个）
- `/api/sync-dirs` 多返回 `drivers` 元数据（含 `browse: path|cid`、`syncer`），面板不再用
  `DRIVER_LABELS` 字面量；目录选择器统一走 `/api/scrape/browse?driver=…`（115 用 cid，其它用 path）
- 新增一个盘的同步 = 注册表加一条 + 一条同步脚本/工作流 job；面板自动出现分组，
  没有同步器的驱动显示「未接入同步器」
- **执行侧仍是三份 job**（sync115 / sync139 / sync）：`sync-openlist.yml` 的 prepare 里按
  `v115/v139/openlist` 取矩阵，新增驱动要在这里加分支 —— 这是脚本层面的必然，不是面板写死
- 已部署：`6e298f0`，面板 `app.js?v=20261206p`

## 设置页：网盘驱动 / 同步 并列（2026-12-06 晚，第五轮，已按用户口径修正）
- **先做错了一版**：把「同步 / 115 / 139 / OpenList」四张卡合并成一张「网盘」——
  用户纠正：**网盘驱动是独立模块，和同步是并列关系**，且 OneDrive 必须和 115/139/OpenList 并列
  （未来 Google Drive / Dropbox 也进这里），后续的同步目录、媒体源、媒体库根都该从「网盘驱动」里取
- 现在结构：
  - **网盘驱动**（`#set-drives`）：OneDrive（租户/Client ID/Secret/邮箱 + 测试连接）、115 云盘、
    移动云盘（139）、OpenList 实例、Google Drive（未接入）、Dropbox（未接入）——同一条目形态
  - **同步**（`#set-sync`）：媒体库根目录（位置 + 路径 + 选择）、同步目录、增量/全量/强制重下
  - 设置页顺序：系统诊断 / 网盘驱动 / 同步 / 媒体库管理 / 用户与账号 / 播放历史
- 媒体库根下拉**不再是写死列表**：`loadLibraryRoot` 调 `/api/drive/accounts?driver=139|openlist`
  + `/api/library-root` 的 onedriveConfigured，按「已配置的盘」动态生成（带账号/实例数量），
  旧配置的后端补一项「旧配置」并提示改选
- 同步目录本来就来自 `drive_accounts`（`/api/sync-dirs` 里 `accounts` 由 `listDriveAccounts` 生成），
  只是现在更直观：账号在「网盘驱动」里授权，同步页按驱动列出账号 → 选目录
- 已部署：`08e6385`，面板 `app.js?v=20261206o`

## 仓库目录下线（2026-12-06 晚，第四轮）## 仓库目录下线（2026-12-06 晚，第四轮）
- 面板「媒体库根目录」下拉、刮削路径的「媒体库根」下拉都不再有「仓库」；
  `POST /api/library-root` 拒绝 `backend=repo`（**旧配置仍能读**：`getRoot` 保留兼容），
  另外只接受 `onedrive / 139 / openlist`
- 新建媒体库弹窗的目录浏览改成**一律在媒体库根里选**（以前后端是 OneDrive 时浏览的却是仓库，
  选出来的路径和 `libraries.local_dir` 口径对不上）
- 面板遇到旧的 `repo` 配置会显示「仓库目录（已下线）」并提示改选；保存会被 400 拒绝
- 脚本侧 repo 后端保留（本地调试/回退用），只是不再从 UI 选
- 现状：线上 `library_root = {backend:"onedrive", root:"strmcf"}`；`libraries` / `items` 两张表都是 0 行，
  没有任何媒体库与条目，扫描跑起来不会产出东西（要建库才能在 Emby 里看到）

## OpenList 当媒体库根（2026-12-06 晚，第三轮）
- `scripts/lib/tree-openlist.mjs`：路径语义的媒体树，复用 `scripts/scrape/lib/drive/openlist.mjs`
  的 list/mkdir/upload/remove/readBytes；凭据优先环境变量 `OPENLIST_URL`（+ `OPENLIST_USER`/`OPENLIST_PASSWORD`，
  或 `OPENLIST_TOKEN`），没有就读 D1 `settings.openlist_accounts` 第一条；报错区分「读 D1 失败」与「没配实例」
- `tree.mjs` 注册 `openlist` 后端 + `openTreeAsync()` 分支；`openTree({backend:'openlist'})` 直接抛
  「请用 openTreeAsync()」（和 139 一样），避免同步路径拿到 Promise
- **实测（真实实例，2026-12-06 20:4x–20:5x）**
  - `list/stat/exists/read`：`/onedrive/ice` 挂载下 `ddd.txt` 读出 2B 正常
  - `write → read back → remove`：`/onedrive/ice/_tree_probe_*/a/b.txt` 全通过（含自动建多级目录），
    探针目录已清理
  - `/115` 挂载能列目录，但取文件 404（该实例 115 驱动返回空 `raw_url`）→ **115 挂载别当媒体库根**
  - `/strm` 是虚拟 strm 挂载：只有 `.strm` 能 fs/get，nfo/图取不到 → **媒体库根不要选在 /strm 里面**
  - 下载链接必须带 `Authorization`：`raw_url` 裸 fetch 会 404（已修 `readBytes` 与 Worker `fileBytes`）
- Worker：`/api/library-root/browse?driver=openlist` 列子目录、`mkdir` 走 `fs/mkdir`；
  图片兜底：`githubRaw` 在 `backend=openlist` 时用 `driveopenlist.fileBytes` 取 `root/rel`
- 面板：「媒体库根目录」下拉启用 OpenList；刮削路径的媒体库根也多了 OpenList
- 已知边界：OpenList 是代理层，能不能读写取决于底下挂载的驱动；选根前先确认那个挂载能下载
- 性能：`fs/list` 实测 0.6–4.5 秒/目录（实例缓存命中时快）；库大了扫描会明显变慢，
  Actions 单次 30 分钟上限要留意
- **已部署**：`ae8a787`（文档 `37e8239`），Actions run 47652011668 成功，面板 `app.js?v=20261206j`；
  线上根仍是 `{backend:'onedrive',root:'strmcf'}`，OpenList 只是**可选**，没切

## 完整复核（2026-12-06 21:1x，用户要求「完整检查验证」）
### 通过的
- 静态：`tsc --noEmit` 0 错误；本轮改动的 9 个 JS/MJS `node --check` 全过
- 自检：识别/命名 85 条全过；媒体树（repo）8 项全过
- **OpenList 真机 10/10**：write → exists → stat(size+mtime) → read → list(顶层/深层) → 覆盖写 → remove → 清理；
  探针目录已删干净
- **139 真机**：D1 凭据兜底生效，索引 10 目录 / 4 文件；缺 `CF_D1_DATABASE_ID` 时报错准确
- **Worker 侧真机**：`driveopenlist` 的 `listDir` / `fileBytes`（缺文件返回 null）/ `mkdir`（建完即删）全过
- `od-probe clean`：自己从 D1 取 OneDrive 凭据后「已清理」
- `apply-layout-env` 四种配置都正确：`{backend:repo,root:media}` → STRM_DIR=media；
  `{backend:openlist,root:影片}` → MEDIA_BACKEND=openlist/MEDIA_ROOT=影片；
  `{backend:onedrive,root:strmcf}` → +ONEDRIVE_DEST=strmcf/LIBRARY_TARGET=onedrive；
  旧 `{target:onedrive,odPath}` 同样归一
- 线上冒烟：面板 `app.js?v=20261206l`；`/api/library-root/browse?driver=openlist|139` → 403（鉴权前）；
  `/api/media?p=…` 缺文件 404；`/emby/System/Info/Public` 200

### 复核发现并修掉的问题
1. OpenList `list` 没有 `mtimeMs` → `scan-offline` 视作「每次都变」，增量扫描退化成全量：
   驱动 `listDir` 现在透传 `modified`，tree `list/stat` 都带 mtime
2. 139 / OpenList 读 D1 凭据失败时报「没配实例」，把网络问题说成配置问题：现在区分「没设 CF 凭据 /
   读 D1 失败 / D1 里没这个账号」
3. `odsync.yml` 没跑 `apply-layout-env`，probe 在 Actions 里只能靠 `ONEDRIVE_*` secrets（面板才是真源）：
   已加注入步骤；`od-probe` / `od-clean-test` 也自己读 D1 的 `onedrive_account`
4. 面板「新建媒体库」弹窗的目录浏览仍按旧字段 `target/odPath` 判断 → 后端是 OneDrive 时浏览的却是仓库：
   改成 `backend/root`
5. `apply-layout-env` 的 `LIBRARY_TARGET` 恒为 repo（读旧 `cfg.target`）、日志 target 恒 repo：改成跟 backend

### 没测到的（说清楚）
- Worker 受保护接口（`browse` / `mkdir`）要管理员 token，没拿你的账号登录去测；
  走的是同一份实现的 Node 真机测试 + 路由冒烟，不是端到端点选
- 115 / 139 作根的完整刮削落盘没跑（139 QPS=1，成本高）；只验证了树与凭据

## 待办（下一步）
1. **115 当媒体库根**：需要 `tree.mjs` 加 115 后端（upload/list/read），面板下拉才可选；
   现在 115 只能当同步源（上传还依赖 ali-oss + 未实测的秒传路径）
2. ~~OpenList 当媒体库根~~：已完成（见上一节），注意选能下载的挂载，别选 /strm 或 /115
3. **139 作根的真机验证**：写一部电影（strm + nfo + poster）看耗时（QPS=1，每张图一次上传），
   再确认 Emby 取图走 `/api/media` 的兜底
4. `--force` 目前不重写已存在的旁挂文件（要重写得先删目标），需要给 force 加「覆盖」语义

已做：`purge_bin`（默认只列，`confirm=true` 才 permanentDelete 清回收站）

## 已知边界（不是 bug，是取舍）
- **139 只当媒体源，不当媒体库根**（用户决定）：139 QPS=1，取图每张一次 API，海报墙不可用；
  OneDrive/Google Drive 这类不怕扫描的盘才做媒体库根
- Worker 取图按 `library_root.backend` 路由；`onedrive` 走 Graph，其它后端暂落回仓库
- 每条刮削路径可覆盖媒体库根：`scrape_config.paths[].libraryRoot = {driver, account, root}`（空=继承全局）
