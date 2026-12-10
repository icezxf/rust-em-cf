# EdgeOne 中继（115 直链）

## 为什么需要它

115 的 open API **屏蔽了 Cloudflare 的出口 IP**：从 Worker / Durable Object 调
`open/ufile/downurl` 一律返回

```
{"state":false,"message":"服务异常","code":590031}
```

实测（同一个 `access_token`、同一个 `pick_code`，只换出口）：

| 出口 | 结果 |
|---|---|
| Cloudflare Worker | `590031 服务异常` ❌ |
| Cloudflare DO（`locationHint: apac`） | `590031` ❌ |
| GitHub Actions（Azure） | `state:true` ✓（所以刮削时 ffprobe 一直正常） |
| 手机 / 家宽 | `state:true` ✓ |
| **EdgeOne 边缘函数（本目录）** | `state:true` ✓ |

→ 115 封的是 **Cloudflare 的 IP 段**，不是所有机房。于是把「换直链」这一小步交给
EdgeOne（腾讯边缘）执行，播放依旧是 302 直连 CDN，视频字节不经过任何 Worker。

## 接口

```http
POST /115
Content-Type: application/json

{
  "access_token": "115 的 access_token",
  "pick_code": "文件的 pickcode",
  "ua": "客户端 User-Agent（必须传！见下）"
}
```

返回：

```json
{ "status": 200, "body": "<115 原始 JSON 字符串>", "via": "edgeone" }
```

`action: "userinfo"` 可改用 `/open/user/info` 做连通性自检。

## ⚠️ UA 必须透传

115 的签名直链**绑定签链时使用的 UA**，实测：

```
用 TestAgent/2.0 签链 → 同 UA 取流 206 ✓
                      → 换 OtherAgent/1.0 403 invalid signature
```

所以中继不能用自己的固定 UA 去签链，必须用**客户端自己的 UA**（Worker 里的
`src/v115.ts` → `getDirectUrlViaRelay` 会把 `resolveUa(request)` 的结果一起 POST 过来）。
漏传的后果就是客户端取流 403 `invalid signature`。

## 部署

EdgeOne Pages（免费版即可），项目里只放本目录：

```
edgeone/
├── index.html          占位首页（Pages 需要至少一个静态文件）
├── functions/115.js    中继函数（POST /115）
└── README.md
```

方式一：EdgeOne 控制台 → Pages → 直接上传本目录。

方式二：用 DSH 的 `edgeone_deploy_folder`（workspacePath/builtFolderPath 都指向本目录，
projectType 选 `fullstack`）。

## 自定义域名

`15.icefire000.qzz.io`（A 记录指向 EdgeOne 给出的 IP，实测 `43.174.24x.34`）。
Worker 侧对应 `wrangler.toml`：

```toml
[vars]
EDGEONE_RELAY = "https://15.icefire000.qzz.io"
```

换域名只需要改这一行并重新部署 Worker；中继代码不用动。

## 排错

| 现象 | 原因 |
|---|---|
| 客户端取流 403 `invalid signature` | 中继没用客户端的 UA 签链（见上） |
| `/115` 返回 `code=590031` | 请求不是从 EdgeOne 出来的（比如本地直调 115），或 115 又扩了封锁范围 |
| `/115` 连不上 | 域名解析/证书问题；先 `curl -s -o /dev/null -w '%{http_code}' https://<域名>/` 看是否 200 |
| 免费版额度用尽 | EdgeOne 控制台看请求数/流量配额 |

## 路由一览

| 路由 | 文件 | 用途 |
|---|---|---|
| `POST /115` | `functions/115.js` | 115 直链（CF 出口被 115 封，必须中继） |
| `POST /139` | `functions/139.js` | 139 API 透传（Actions→139 常超时；EdgeOne 国内节点 ~0.5s） |
| `POST /sub` | `functions/sub.js` | jav50 字幕（抓作品页 → 解析带 exp/sig 的签名 srtUrl → 下载） |

## 为什么字幕也要中继

实测（同一时刻）：

| 出口 | jav50 作品页 | jav50 字幕 |
|---|---|---|
| Cloudflare Worker | 451 | 451 |
| GitHub Actions（Azure） | 时好时坏 | 451 / 404 交替 |
| **EdgeOne（腾讯边缘）** | 200 | 200（签名链接） |

另外 jav50 2026-12 起改了规则：裸 `/subtitles/<code>-<lang>.srt` 一律 404，
必须先抓作品页、取出 `"srtUrl":"/subtitles/xxx.srt?exp=..&sig=.."` 再下载（exp 有时效）。
