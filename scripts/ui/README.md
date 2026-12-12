# UI 真实浏览器验证（可选工具）

这两个脚本用无头浏览器**真实渲染**页面，做布局审计与截图，
避免只靠代码推断界面效果。它们不是构建依赖，**不会**被 `npm ci` 安装。

## 用法

```bash
# 1) 临时装 puppeteer（不会写进 package.json）
PUPPETEER_DOWNLOAD_BASE_URL=https://cdn.npmmirror.com/binaries/chrome-for-testing \
  npm i puppeteer --no-save --no-audit --no-fund

# 2) 指定浏览器路径（本机 proot/aarch64 需要用镜像手动下载解压）
export PUPPETEER_EXECUTABLE_PATH=/tmp/chs/chrome-headless-shell-linux-arm64/chrome-headless-shell

# 3) 跑
node scripts/ui/audit.mjs        # 三档视口的渲染后布局审计（配色/溢出/字号/热区）
node scripts/ui/screenshots.mjs  # 三档截图到 /tmp/shot-*.png
```

`audit.mjs` 检查：按钮实际计算配色、正文字号、输入框高度、页面级横向溢出、
顶部/底部导航可见性、JS 运行时错误，以及：

- **隐藏元素泄漏**：带 `hidden` / `.hidden` 的元素是否真的 `display:none`
  （`.modal{display:grid}` 曾覆盖 `.hidden`，导致模糊遮罩盖住登录页）
- **命中测试**：视口中心 `elementFromPoint` 是否落在可见内容上、是否被隐藏层拦截

这两项是纯样式/溢出审计抓不到的——必须做真实渲染与命中测试。

## 已发现并修复的问题（2026-12-12）

1. **`--ink: var(--ink)` 自引用** → 主按钮白底白字（浏览器解析失败后文字继承成白色）
2. **375px 顶部导航溢出** → 「刮削/设置」被裁到屏幕外，改为窄屏可横向滚动
3. **登录页被 modal 遮罩盖住** → 去掉 `!important` 后 `.hidden` 被 `.modal{display:grid}`
   覆盖，整页虚化无法输入；改为 `.hidden.hidden`（特异性 0,2,0）修复

三个问题都是**只靠读代码/配色审计看不出来**、装了浏览器实测才暴露的。

## 图片加载性能（2026-12-12）

视觉复核时发现海报加载 4~5 秒：响应虽带 `Cache-Control`，但带
Authorization 的请求 Cloudflare 默认不缓存，每次都回源 OneDrive。
`src/emby/images.ts` 加 Cache API 边缘缓存（缓存键含 userId 防越权）后实测：

```
第1次 5.4s (miss) → 第2/3次 1.4s (hit)
```

响应头 `x-img-cache: hit/miss` 可用来验证。
