# Rust-Em 管理（Android App）

位于 `rust-em-cf` 仓库的 `app/` 目录，是一个独立的 Flutter Android 客户端，
**不修改网页源码**，也不写死服务器地址。

## 这个 App 做了什么

- 原生登录页：填写**服务器地址**、管理员用户名和密码，请求该服务器的
  `POST /api/login` 校验（只允许管理员）；登录成功后记住服务器地址和会话，
  下次启动免登录加载。密码不保存。
- 登录后进入系统 WebView 打开管理前端，默认进入**演员页**（地址带 `#actors`）。
- 网页端自己退出/会话失效时，App 会回到原生登录页；返回键优先网页后退。
- App 内注入少量 CSS/JS（只在 App 的 WebView 生效）：
  - 隐藏底部/侧边栏的 **电影**、**剧集** 导航入口；
  - 登录后如果页面落在电影/剧集页，自动切到演员页。
- 服务器地址可填 `https://your-server.example.com` 或 `host:port`（未写协议时默认 `https://`），
  自动规范化并记住；允许 HTTP 服务器（Android 已开 cleartext）。

## 构建 APK

在 `rust-em-cf` 仓库根执行：

```sh
cd app
flutter pub get
flutter build apk --release
```

APK 输出在：

```text
build/app/outputs/flutter-apk/app-release.apk
```

推送到 `main` 后，GitHub Actions 会自动构建并发布到 Release（tag 形如 `app-v1.0.0`）。

## 说明

- Release 包默认沿用 Flutter 模板的 debug 签名，适合个人侧载；上架应用商店前需在 `android/app/build.gradle.kts` 配置正式签名。
- `INTERNET` 权限已经写入 `android/app/src/main/AndroidManifest.xml`。
