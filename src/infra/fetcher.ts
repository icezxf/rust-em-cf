/**
 * 区域固定的抓取器（Durable Object）。
 *
 * 为什么要它：Worker 默认在「调用方附近」的机房执行，出口 IP 也跟着走 ——
 * GitHub Actions 在美国 → Worker 在美国出口 → javdb / jav50 直接 403 / 451。
 * 而 Durable Object 可以用 locationHint 把执行位置钉在指定区域（这里用 apac 亚太），
 * 出口就固定在亚太，绕开地区封锁。
 *
 * 用 SQLite-backed DO（免费计划也可用），见 wrangler.toml 的 migrations。
 */
export class Fetcher {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  constructor(_state: unknown, _env: unknown) {}

  // 115 API 全局 1 QPS 令牌桶：DO 单实例天然串行（input gates），
  // 这里只控制相邻两次 115 请求的间隔。模块级变量在 DO 实例内持久（回收后重建无妨）。
  private next115At = 0;
  private async throttle115(): Promise<void> {
    const now = Date.now();
    const wait = Math.max(0, this.next115At - now);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.next115At = Date.now() + 1000;
  }

  async fetch(request: Request, env: { CI_REFRESH_TOKEN?: string }): Promise<Response> {
    const req = (await request.json().catch(() => null)) as
      | { url?: string; headers?: Record<string, string>; method?: string; body?: string;
          op?: string; token?: string; path?: string; account?: string; fileId?: string; dir?: boolean }
      | null;

    // v115-delete 是 Worker 内部通过 binding 调用（外部拿不到 DO stub）：
    // 凭据就是 115 access_token 本身（只有 Worker 能从 D1 读到），独立于 CI_REFRESH_TOKEN。
    // 放在通用代理鉴权之前——通用代理是「任意 URL 透传」，必须 CI token；删 115 固定域名无需。
    if (req?.op === "v115-delete") {
      // 下面 v115 分支会校验 token 非空并直连 proapi.115.com（域名写死，无 SSRF 风险）
    } else {
      // 安全：通用代理若无鉴权 + 不限域名，任何能拿到 stub 的调用方都能请求内网/元数据地址。
      const want = String(env?.CI_REFRESH_TOKEN || "");
      const got = request.headers.get("X-CI-Token") || "";
      if (!want || !got || got.length !== want.length || got !== want) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
    }

    // ===== 115 删除（按路径解析 fileId → parent_id → /open/ufile/delete）=====
    // 全部 115 API 经本 DO 的 1 QPS 令牌桶串行，与脚本侧 throttle115 语义一致。
    if (req?.op === "v115-delete") {
      const token = String(req.token || "");
      const pathStr = String(req.path || "");
      const dirMode = req.dir === true; // 电影/剧/季：删整个文件夹（含所有侧车/分片）
      if (!token || !pathStr) return new Response(JSON.stringify({ ok: false, error: "missing token/path" }), { status: 400 });
      try {
        const API = "https://proapi.115.com";
        const call115 = async (p: string, params: Record<string, string>, method: "GET" | "POST" = "GET") => {
          await this.throttle115();
          const q = new URLSearchParams(params);
          const url = method === "GET" ? `${API}${p}?${q}` : `${API}${p}`;
          const r = await fetch(url, {
            method,
            headers: { Authorization: `Bearer ${token}`, "User-Agent": "Mozilla/5.0", ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
            body: method === "POST" ? q.toString() : undefined,
            signal: AbortSignal.timeout(30000),
          });
          return await r.json() as { state?: boolean | number; code?: number; data?: unknown };
        };
        const segs = pathStr.split("/").map((s) => s.trim()).filter(Boolean);
        // dirMode=true ：最后一段是「要删的文件夹」，前面的段逐级解析到它的父 cid。
        // dirMode=false：最后一段是文件名，前面的段逐级解析到文件所在目录 cid。
        const targetName = segs.pop() || "";
        if (!targetName) return new Response(JSON.stringify({ ok: false, error: "空路径", path: pathStr }), { status: 200 });
        // 记录路径上每一级的 {fid, parentCid}，删完目标后用于向上清空气目录。
        const chain: { name: string; fid: string; parentCid: string }[] = [];
        let cid = "0";
        for (const seg of segs) {
          const j = await call115("/open/ufile/files", { cid, show_dir: "1", limit: "1000", offset: "0" });
          const arr = Array.isArray(j.data) ? j.data as { fn?: string; fid?: string; fc?: string }[] : [];
          const hit = arr.find((e) => (e.fn || "") === seg && String(e.fc) === "0");
          if (!hit?.fid) return new Response(JSON.stringify({ ok: false, error: `目录不存在: ${seg}`, path: pathStr }), { status: 200 });
          chain.push({ name: seg, fid: String(hit.fid), parentCid: cid });
          cid = String(hit.fid);
        }
        const jList = await call115("/open/ufile/files", { cid, show_dir: dirMode ? "1" : "0", limit: "1000", offset: "0" });
        const entries = Array.isArray(jList.data) ? jList.data as { fn?: string; fid?: string; fc?: string }[] : [];
        let deletedName = "";
        if (dirMode) {
          // 整目录删：115 /open/ufile/delete 传目录 fid + 父 cid 即递归删整棵，
          // 侧车/分片全带走（对齐 QMS delete115Folders）。
          const folder = entries.find((e) => (e.fn || "") === targetName && String(e.fc) === "0");
          if (!folder?.fid) return new Response(JSON.stringify({ ok: false, error: `文件夹不存在: ${targetName}`, path: pathStr }), { status: 200 });
          const jDel = await call115("/open/ufile/delete", { parent_id: cid, file_ids: String(folder.fid) }, "POST");
          if (!(jDel.state === true || jDel.state === 1 || jDel.code === 200)) return new Response(JSON.stringify({ ok: false, error: `115 删除目录 code=${jDel.code}`, path: pathStr }), { status: 200 });
          deletedName = targetName;
        } else {
          // 单文件删（Episode）：列当前目录，按视频 basename 前缀匹配删所有 sidecar（nfo/图/mediainfo/字幕）。
          const files = entries as { fn?: string; fid?: string }[];
          const baseName = targetName.replace(/\.[^.]+$/, "");
          const toDelete = files.filter((e) => {
            const n = String(e.fn || "");
            return !!e.fid && (n === targetName || n.startsWith(baseName + ".") || n.startsWith(baseName + "-"));
          }).map((e) => String(e.fid));
          if (!toDelete.length) return new Response(JSON.stringify({ ok: false, error: `文件不存在: ${targetName}`, path: pathStr }), { status: 200 });
          const jDel = await call115("/open/ufile/delete", { parent_id: cid, file_ids: toDelete.join(",") }, "POST");
          if (!(jDel.state === true || jDel.state === 1 || jDel.code === 200)) return new Response(JSON.stringify({ ok: false, error: `115 delete code=${jDel.code}`, path: pathStr }), { status: 200 });
          deletedName = targetName;
        }
        // 向上清空气目录：从 chain 末尾（目标/文件的父目录）开始，逐层校验「真空」才删。
        // 全部复用本 DO 的 1 QPS 令牌桶，不破坏 115 QPS=1 红线。
        // 安全边界：只清深度 >=3 的目录、最多 3 层，绝不碰根/账号/媒体大类目录。
        let cleaned = 0;
        const maxLevels = 3;
        const minDepth = 3;
        for (let i = chain.length - 1; i >= 0 && cleaned < maxLevels; i--) {
          if (i + 1 < minDepth) break;
          const node = chain[i];
          const jCheck = await call115("/open/ufile/files", { cid: node.fid, show_dir: "1", limit: "1", offset: "0" });
          const kids = Array.isArray(jCheck.data) ? jCheck.data : [];
          const listOk = jCheck.state === true || jCheck.state === 1 || jCheck.code === 200;
          if (!listOk || kids.length > 0) break; // 列失败或非空 → 停止，安全
          const jDel2 = await call115("/open/ufile/delete", { parent_id: node.parentCid, file_ids: node.fid }, "POST");
          if (!(jDel2.state === true || jDel2.state === 1 || jDel2.code === 200)) break;
          cleaned += 1;
        }
        return new Response(JSON.stringify({ ok: true, deleted: deletedName, cleaned, path: pathStr }), {
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String((e as Error)?.message || e).slice(0, 200) }), { status: 200 });
      }
    }

    const url = req && req.url;
    if (!url) return new Response(JSON.stringify({ error: 'missing url' }), { status: 400 });
    // 域名白名单：这个 DO 只服务于 javdb/jav50/115 等固定外部站点，绝不能代理任意 URL
    const ALLOWED_HOSTS = ["javdb.com", "www.javdb.com", "jav50.com", "javzimu.com", "proapi.115.com", "passportapi.115.com"];
    let u: URL;
    try { u = new URL(url); } catch { return new Response(JSON.stringify({ error: 'bad url' }), { status: 400 }); }
    if (u.protocol !== "https:" || !ALLOWED_HOSTS.includes(u.hostname.toLowerCase())) {
      return new Response(JSON.stringify({ error: 'host not allowed' }), { status: 403 });
    }
    try {
      const r = await fetch(url, {
        method: req?.method || 'GET',
        ...(req?.body ? { body: req.body } : {}),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          ...(req?.headers || {}),
        },
        redirect: 'follow',
      });
      const text = await r.text();
      return new Response(JSON.stringify({ status: r.status, text, via: 'do-apac' }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    } catch (e) {
      return new Response(JSON.stringify({ status: 0, error: String((e as Error)?.message || e).slice(0, 120) }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
  }
}
