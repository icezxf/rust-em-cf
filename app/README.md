# Rust-Em 管理（Android App）

位于 `rust-em-cf` 仓库的 `app/` 目录，是一个 Flutter Android 壳，直接加载
`https://re.icefire000.eu.org/`，**不修改网页源码**。

## 这个 App 做了什么

- 用系统 WebView 打开现有管理前端，默认进入**演员页**（地址带 `#actors`）。
- App 内注入少量 CSS/JS（只在 App 的 WebView 生效）：
  - 隐藏底部/侧边栏的 **电影**、**剧集** 导航入口；
  - 登录后如果页面落在电影/剧集页，自动切到演员页。
- 保留网页端原有登录状态（WebView 本地存储）和所有接口。
- 支持 Android 返回键：能后退就后退，否则退出 App；支持加载进度条和加载失败重试。

## 构建 APK

需要 Flutter SDK（Android SDK 24+）。

```sh
cd app
flutter pub get
flutter build apk --release
```

APK 输出在：

```text
build/app/outputs/flutter-apk/app-release.apk
```

> 如果应用域名变化，改 `lib/main.dart` 里的 `_homeUrl` 即可。

## 说明

- Release 包默认沿用 Flutter 模板的 debug 签名，适合个人侧载；上架应用商店前需在 `android/app/build.gradle.kts` 配置正式签名。
- 需要的 `INTERNET` 权限已经写入 `android/app/src/main/AndroidManifest.xml`。
- 这是 WebView 壳方案：网页更新会自动生效，App 本身不需要跟着发版。
