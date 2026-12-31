# Rust-Em 管理（原生 Android App）

位于 `rust-em-cf` 仓库的 `app/` 目录，是一个**原生 Flutter** Android 客户端，
不修改网页源码、不使用 WebView，直接调用服务器现有的 `/api/*` 与 `/emby/*` 接口。

## 功能

- **登录**：服务器地址（不写死默认值）、管理员用户名、密码；`POST /api/login` 校验管理员身份。
  记住服务器地址、用户名和会话（密码不保存）；会话失效自动回到登录页。
- **演员**：演员网格、搜索（200ms 防抖）、按作品数/姓名/生日排序、按媒体库/是否有头像/是否有档案筛选、
  每页 120 条加载更多、选择模式与批量刷新、全部刷新（增量/全量）、
  演员详情（大图、资料、标签、外链、作品）、换头像（JavStash / StashDB / gfriends 候选或自定义 URL）。
- **刮削**：每组路径（影视 / 日系 AV / 欧美）的添加、编辑、启停、删除、单路径开始；
  「开始刮削」全量触发、每条路径条数上限；数据源配置（TMDB / JavStash / JavDB / Jav8 / hbook / jav50 /
  MetaTube / StashDB / TPDB / DeepL）；运行设置（QPS/并发/dryRun）；刮削记录筛选、搜索与人工修正。
- **设置**：系统诊断、媒体库管理、图片生成、用户管理与媒体库权限、直播 TV（M3U/EPG/订阅账号）、
  播放历史、网盘驱动（OneDrive 凭据与测试、115 扫码授权与刷新、139 扫码授权、OpenList 实例管理）、
  同步（增量/重建映射/强制重下、媒体库根、同步目录、通知同步 token）。
- 底部三个页签：**演员 / 刮削 / 设置**（不含电影、剧集页面）。

## 构建 APK

在 `rust-em-cf` 仓库根执行：

```sh
cd app
flutter pub get
flutter analyze
flutter build apk --release --split-per-abi
```

输出：`build/app/outputs/flutter-apk/app-{abi}-release.apk`。

推送到 `main` 后，GitHub Actions（`.github/workflows/android-release.yml`）会自动编译并发布到
Release（tag 形如 `app-v2.0.0`），按 ABI 拆分为三个 APK；使用 GitHub Secrets 中固定的
release 签名密钥，后续版本可直接覆盖安装。

## 说明

- 服务器地址可填 `https://your-server.example.com` 或 `host:port`（未写协议时默认 `https://`），
  自动规范化并记住；允许 HTTP 服务器（Android 已开 cleartext）。
- 服务端返回 401/403 时会清除本地会话并回到登录页。
- `INTERNET` 权限在 `android/app/src/main/AndroidManifest.xml`。
