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

  async fetch(request: Request, env: { CI_REFRESH_TOKEN?: string }): Promise<Response> {
    // 安全：DO 是「亚太出口代理」，若无鉴权 + 不限域名，任何能拿到 stub 的调用方
    // 都能让它请求内网/元数据地址（169.254.169.254、localhost、CF 内部端点）并回显响应。
    const want = String(env?.CI_REFRESH_TOKEN || "");
    const got = request.headers.get("X-CI-Token") || "";
    if (!want || !got || got.length !== want.length || got !== want) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    const req = (await request.json().catch(() => null)) as
      | { url?: string; headers?: Record<string, string>; method?: string; body?: string }
      | null;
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
