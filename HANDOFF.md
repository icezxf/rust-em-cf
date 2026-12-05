# 刮削模块交接（2026-12-05）

## 当前状态
电影链路已验证通过；剧集链路基本通过，识别层还剩「方括号堆叠文件名」未完全对齐 QMS。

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

## 待办（按优先级）
1. **方括号堆叠文件名**：`[FRDS][寒战][2012][1080p]` 标题残留 "FRDS"；
   `【字幕组】【沙丘2】…` 全角括号未处理。

   **已知修法（顺序不能反）**，改 `scripts/scrape/lib/title.mjs`：
   a. 全角转半角必须最先做（`【】（）《》｜－` → `[]()<>|-`），
      当前 SplitTitle 的转换在「开头括号剥离」之后，导致全角命名走不到
   b. SplitTitle 切段：按 `][` / `)(` / `}{`（出现 ≥3 次）切分，逐段去首尾括号
   c. 切段后过滤「纯英文/数字短段」（如 `FRDS`、`WiKi`、`2160p`、`x264`）：
      `/^[A-Za-z0-9.\-]{2,12}$/` 且不含中文的段直接丢弃
   d. 再剥离含明确组名的括号（字幕组/字幕社/压制/Raws/RAW）
   e. 最后提年份（只取第一个 19xx/20xx，且该段不能被当作纯数字集号）

   当前残留：`[FRDS][寒战][2012][1080p][BluRay]` → "FRDS 寒战"（年份已对）；
   `【字幕组】【沙丘2】【2024】【2160p】` → 回退原始文件名。
   回归样例见下方「识别回归用例」。
2. 剧集目录结构在真实产出中验证（`Season 3` / `season.nfo` / 剧根 season03-poster）
3. 洗版（重命名/移动）未对齐：QMS 用命名模板，我们沿用源名
4. QMS `RemovePreExlucde` 4 条特殊正则、`《》` 标题提取未验证

## 关键约定
- 用户要求：**不要本机测试，直接改代码部署**；云端一律用 GitHub Actions 跑
- 用户要求：**以标准 Emby 为主**，QMS 只作行为参考（NFO/识别可抄，字段按 Emby 标准）
- 部署命令（普通 wrangler 会 fetch failed）：
  `node --no-network-family-autoselection --dns-result-order=ipv4first node_modules/wrangler/bin/wrangler.js deploy`
- 仓库推送用 Git Data API（Contents API 不稳定）

## 测试环境
- 139 测试目录：`/测试/整理前|整理后/电影`、`/测试/整理前|整理后/电视剧`
- 参照：`/整理完成/...`（QMS 产出，用于逐字段对比）
- 云端触发：scrape.yml（inputs: kind=movie|tv, dry_run=false, limit）
             scan.yml（inputs: full=true）

## 识别回归用例（改 title.mjs 后必须跑）
```js
const { parseName } = await import('./scripts/scrape/lib/title.mjs');
// 电影：不做季集识别，片名数字不能被吃
['1917.mkv','2012.mkv','沙丘2.mkv','流浪地球2.mkv','10 Cloverfield Lane.mkv',
 '寒战 (2012).mkv','寒战 (2012) 1080p BluRay x264 DTS-HD MA 5.1.mkv',
 '沙丘2 2024 2160p UHD HDR10 DDP5.1.mkv','第二十条 2024 4K HDR10 国语中字.mkv',
 '[FRDS][寒战][2012][1080p][BluRay].mkv','【字幕组】【沙丘2】【2024】【2160p】.mkv']
 .forEach(c => console.log(c, parseName(c,{kind:'movie'})));
// 剧集：12 条季集正则
['龙族_S03E03_4K_HDR.mkv','[字幕组] 龙族 - 03 [1080p].mkv','龙族 第3季 第3集.mkv',
 '龙族 Season 3 Episode 3.mkv','龙族 3x03.mkv','龙族 03.mkv',
 'House.of.the.Dragon.S03E03.mkv']
 .forEach(c => console.log(c, parseName(c,{kind:'tv'})));
```
期望：电影 title 不含季集数字、year 正确；剧集 S/E 正确、title 不含方括号。
