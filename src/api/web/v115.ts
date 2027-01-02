/**
 * 面板 API（从 web.ts 拆出；共用 helper 仍从 ../web 引入）
 */
import { getSetting, setSetting } from "../../infra/db";
import type { Env } from "../../infra/types";
import { json } from "../../infra/util";
import { memoizeEdgeIf } from "../../infra/memo";
import { loadToken as loadV115Token, forceRefreshToken } from "../../drives/v115";
import { DEFAULT_115_APPID, qrStatus, getQrCode, pollTokenDirect, saveToken, V115_APPS, loadToken, clearToken as clearV115Token, listDir } from "../../drives/v115";
import { listAccounts as listDriveAccounts } from "../../drives/driveaccounts";
import { requireAdmin, ciAuthorized, sync115Account, safeName } from "../web";

export async function webV115AuthStart(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  let appId = DEFAULT_115_APPID;
  let account = "";
  try {
    const body = await request.json().catch(() => ({})) as { app_id?: string; account?: string };
    if (body.app_id && /^\d+$/.test(body.app_id)) appId = body.app_id;
    // 必须先判原始值再 safeName：safeName("") 会兜底成 "default"，
    // 导致下面的 if (!account) 永远不成立，又造出幽灵 default 账号
    const raw = String(body.account || "").trim();
    if (raw) account = safeName(raw);
  } catch { /* 无 body */ }
  // 账号名必填：之前空名字会落成 'default'，在 115 里造出一个谁都不认识的账号
  if (!account) return json({ error: "缺少账号名 account（不做 default 兜底）" }, 400);
  try {
    const qr = await getQrCode(appId);
    await setSetting(env, "v115_pending", JSON.stringify({
      uid: qr.uid, time: qr.time, sign: qr.sign, verifier: qr.verifier, app_id: appId,
      account, at: Math.floor(Date.now() / 1000),
    }));
    return json({ qrcode: qr.qrcode, uid: qr.uid });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e) }, 500);
  }
}

/** 115 授权成功后把凭据同步进 drive_accounts（sync 用账号表分发） */

export async function webV115AuthPoll(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const pending = JSON.parse((await getSetting(env, "v115_pending")) || "null") as {
    uid: string; time: number; sign: string; verifier: string; app_id: string; account?: string; at: number;
  } | null;
  if (!pending) return json({ status: -1, error: "没有进行中的授权，请先获取二维码" });
  // 旧版本可能写入了不带 account 的 pending；这类必须重新扫码，
  // 不能落成 default 账号（历史上因此在 115 里多出一个幽灵账号）
  if (!String(pending.account || "").trim()) {
    await setSetting(env, "v115_pending", "");
    return json({ status: -1, error: "授权会话缺少账号名（旧版本遗留），请重新获取二维码" });
  }
  if (Math.floor(Date.now() / 1000) - pending.at > 300) {
    return json({ status: 5, error: "二维码已过期，请重新获取" });
  }
  try {
    // 优先直接尝试换 token（绕过 qrcodeapi/get/status，该域名从海外访问常超时）
    const direct = await pollTokenDirect(pending.uid, pending.verifier, pending.app_id);
    if (direct.token) {
      await saveToken(env, direct.token, pending.account);
      await sync115Account(env, direct.token, pending.account);
      await setSetting(env, "v115_pending", "");
      return json({ status: 2, ok: true });
    }
    // 没拿到 token：用 status 接口判断真实状态。
    // 115 在「还没扫码」时会返回「老乡验证失败」，那不是错误，不能当失败处理。
    let status = -1;
    try { status = await qrStatus(pending.uid, pending.time, pending.sign); } catch { /* 超时忽略 */ }

    if (status === 2) {
      // 已扫码确认：再换一次 token
      const retry = await pollTokenDirect(pending.uid, pending.verifier, pending.app_id);
      if (retry.token) {
        await saveToken(env, retry.token, pending.account);
        await sync115Account(env, retry.token, pending.account);
        await setSetting(env, "v115_pending", "");
        return json({ status: 2, ok: true });
      }
      return json({ status: 1, pending: true, error: retry.error || "已扫码，正在换取令牌" });
    }
    if (status === 3 || status === 5) return json({ status: 5, error: "二维码已过期，请重新获取" });

    const weird = /老乡验证失败|验证失败/i.test(direct.error || "");
    if (direct.pending || weird || status === 0 || status === 1) {
      return json({ status: 1, pending: true });
    }
    return json({ status: -1, error: direct.error || "授权失败" });
  } catch (e) {
    return json({ status: -1, error: String(e instanceof Error ? e.message : e) });
  }
}

/** 可选 AppID 列表 */

export async function webV115Apps(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  return json({ apps: V115_APPS });
}

/** 授权状态 */

export async function webV115Status(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  try {
    const tok = await loadToken(env);
    // 多账号：凭据在 drive_accounts，v115_auth 可能为空
    let accs: { name: string; uid?: string; expires_at?: number }[] = [];
    try {
      const rows = await listDriveAccounts(env, "115");
      const nowSec = Math.floor(Date.now() / 1000);
      accs = rows.map((r) => {
        let uid = "", exp = 0;
        try { const c = JSON.parse(r.credentials); uid = String(c.uid || ""); exp = Number(c.expires_at || 0); } catch { /* ignore */ }
        // valid 表示这条凭据的 access_token 现在还能用（过期即无效，
        // 前端徽标要用这个，否则凭据失效也会显示"已授权"）
        return { name: r.name, uid, expires_at: exp, valid: exp > nowSec };
      });
    } catch { /* ignore */ }
    return json({
      // 注意：只看账号表会把"凭据存在但已失效"误报成已授权
      authorized: !!tok,
      uid: tok?.uid || accs[0]?.uid || "",
      app_id: tok?.app_id || "",
      expires_at: tok?.expires_at || accs[0]?.expires_at || 0,
      accounts: accs,
    });
  } catch (e) {
    return json({ authorized: false, error: String(e instanceof Error ? e.message : e) });
  }
}

/** CI（刮削/同步）用的共享密钥鉴权：X-CI-Token 必须等于 wrangler secret CI_REFRESH_TOKEN */

export async function webV115Refresh(request: Request, env: Env): Promise<Response> {
  // 管理端按钮用登录态；CI 用共享密钥（刮削发现 token 过期时来请求刷新）
  const viaCi = await ciAuthorized(request, env);
  const ok = viaCi || Boolean(await requireAdmin(request, env));
  if (!ok) return json({ error: "unauthorized" }, 401);
  // 不传账号一律拒绝：以前默认成 "default"，一旦有人漏带参数就会刷出一个叫 default 的
  // 幽灵账号（历史上出过一次，导致播放侧按第一个账号兜底、账号列表多一行）。
  // 脚本侧规则也是「账号为空就报错、不做 default 兜底」，这里对齐。
  const accountRaw = String(new URL(request.url).searchParams.get("account") || "").trim();
  if (!accountRaw) return json({ error: "缺少 account 参数（115 刷新必须指定账号，不做 default 兜底）" }, 400);
  const account = safeName(accountRaw);   // accountRaw 已非空，safeName 不会兜底成 default
  // CI 侧（刮削/同步自动请求）不强制轮换：token 还够用就直接复用，
  // 否则并发反复请求会让 refresh_token 不断轮换、旧 token 立刻失效而互相打死。
  const force = !viaCi || new URL(request.url).searchParams.get("force") === "1";
  try {
    const r = await forceRefreshToken(env, account, force);
    return json(r);
  } catch (e) {
    return json({ ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 160) }, 500);
  }
}

export async function webV115Clear(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  await clearV115Token(env);
  return json({ ok: true });
}

/* ============ 同步目录配置 ============ */
// 同步配置：每个驱动可有多个账号，每个账号有自己的目录列表。
// 路径规则：strm/<driver>/<account>/<同步目录>/...

export async function webV115Browse(request: Request, env: Env, url: URL): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "forbidden" }, 403);
  const cid = (url.searchParams.get("cid") || "0").trim();
  try {
    const tok = await loadToken(env);
    if (!tok) return json({ error: "115 未授权" }, 400);
    // 115 列目录缓存 60s（跨 isolate + 进程内）：目录选择器来回点/重开同一目录不再每次打 115 open API；
    // 空结果不缓存（115 偶发 770004 限流后重试拿到空，不能把它固化 60s）。
    const entries = await memoizeEdgeIf(
      `v115:ls:${tok.uid || ''}:${cid || '0'}`,
      60 * 1000,
      () => listDir(tok, cid || "0", { env }),
      (v) => v.length > 0,
    );
    return json({ cid, entries: entries.filter((e: { is_dir: boolean }) => e.is_dir).map((e) => ({ name: e.name, fid: e.fid || "", isDir: true })) });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e).slice(0, 200) }, 500);
  }
}

/* ============ 演员管理 ============ */

export async function webV115Raw(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const pc = new URL(request.url).searchParams.get("pickcode") || "";
  if (!pc) return json({ error: "need pickcode" }, 400);
  const token = await loadV115Token(env);
  if (!token) return json({ error: "no token" }, 503);
  const uaParam = new URL(request.url).searchParams.get("ua");
  const ua = uaParam || request.headers.get("User-Agent") || "QEMU/1.0";
  const out: Record<string, unknown> = { ua, uid: token.uid, app_id: token.app_id, has_access: !!token.access_token };
  try {
    const r = await fetch("https://proapi.115.com/open/ufile/downurl", {
      method: "POST",
      headers: { "Authorization": `Bearer ${token.access_token}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": ua },
      body: new URLSearchParams({ pick_code: pc }).toString(),
      signal: AbortSignal.timeout(20000),
    });
    out.downurl_status = r.status;
    out.downurl_body = (await r.text()).slice(0, 500);
  } catch (e) {
    out.downurl_error = String(e instanceof Error ? e.message : e);
  }
  // 变体 A：user_id 传数字 ID（user/info 里的 user_id），而不是 QR 返回的哈希 uid
  const numUid = new URL(request.url).searchParams.get("uid") || "";
  try {
    const body = numUid ? { pick_code: pc, user_id: numUid } : { pick_code: pc, user_id: token.uid };
    const r2 = await fetch("https://proapi.115.com/open/ufile/downurl", {
      method: "POST",
      headers: { "Authorization": `Bearer ${token.access_token}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": ua },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(20000),
    });
    out.downurl_with_uid = (await r2.text()).slice(0, 400);
    out.downurl_with_uid_used = numUid || token.uid;
  } catch (e) { out.downurl_with_uid_err = String(e); }
  // 变体 B：video/play（m3u8 播放地址）
  try {
    const r3 = await fetch(`https://proapi.115.com/open/video/play?pick_code=${encodeURIComponent(pc)}`, {
      headers: { "Authorization": `Bearer ${token.access_token}`, "User-Agent": ua },
      signal: AbortSignal.timeout(20000),
    });
    out.video_play = (await r3.text()).slice(0, 400);
  } catch (e) { out.video_play_err = String(e); }
  // 变体 C：文件详情（确认 pickcode 是否还有效）
  try {
    const r4 = await fetch(`https://proapi.115.com/open/ufile/detail?pick_code=${encodeURIComponent(pc)}`, {
      headers: { "Authorization": `Bearer ${token.access_token}`, "User-Agent": ua },
      signal: AbortSignal.timeout(20000),
    });
    out.detail = (await r4.text()).slice(0, 400);
  } catch (e) { out.detail_err = String(e); }
  // 若给了 cid：列目录原始字段（含 pc=pick_code），用来比对库里存的 pick_code 是否过期
  const cid = new URL(request.url).searchParams.get("cid");
  if (cid) {
    try {
      const lim = new URL(request.url).searchParams.get("limit") || "30";
      const r5 = await fetch(`https://proapi.115.com/open/ufile/files?cid=${encodeURIComponent(cid)}&limit=${encodeURIComponent(lim)}&show_dir=${new URL(request.url).searchParams.get("files_only") ? "0" : "1"}&o=file_name&asc=1`, {
        headers: { "Authorization": `Bearer ${token.access_token}`, "User-Agent": ua },
        signal: AbortSignal.timeout(20000),
      });
      const j5 = (await r5.json()) as { data?: Array<Record<string, unknown>> };
      // 原样返回前 3 条的字段，避免猜字段名
      out.files_raw = (j5.data || []).slice(0, 40).map((f) => ({ fn: f.fn, fc: f.fc, pc: f.pc, fs: f.fs }));
    } catch (e) { out.files_err = String(e); }
  }
  // 账号信息探测：看是否 VIP 过期 / 被风控
  for (const path of ["/open/user/info", "/open/user/status", "/open/ufile/info"]) {
    try {
      const rr = await fetch(`https://proapi.115.com${path}`, {
        headers: { "Authorization": `Bearer ${token.access_token}`, "User-Agent": ua },
        signal: AbortSignal.timeout(15000),
      });
      out["user" + path.replace(/\W/g, "_")] = (await rr.text()).slice(0, 3000);
    } catch (e) { out["user_err" + path.replace(/\W/g, "_")] = String(e).slice(0, 80); }
  }
  // 搜索：用一个当前真实存在的文件验证 downurl 是否与 pickcode 新旧有关
  const kw = new URL(request.url).searchParams.get("search");
  if (kw) {
    try {
      const r6 = await fetch("https://proapi.115.com/open/ufile/search", {
        method: "POST",
        headers: { "Authorization": `Bearer ${token.access_token}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": ua },
        body: new URLSearchParams({ search_value: kw, limit: "8", offset: "0" }).toString(),
        signal: AbortSignal.timeout(20000),
      });
      const j6 = (await r6.json()) as { state?: boolean; data?: Array<Record<string, unknown>>; message?: string; code?: number };
      out.search_state = j6.state; out.search_msg = j6.message; out.search_code = j6.code;
      const arr = (j6.data ?? []) as Array<Record<string, unknown>>;
      out.search_hits = arr.slice(0, 5).map((f) => ({ fn: f.fn, fc: f.fc, pc: f.pc }));
      const first = arr.find((f) => f.pc && String(f.fc) === "1");
      if (first) {
        const r7 = await fetch("https://proapi.115.com/open/ufile/downurl", {
          method: "POST",
          headers: { "Authorization": `Bearer ${token.access_token}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": ua },
          body: new URLSearchParams({ pick_code: String(first.pc) }).toString(),
          signal: AbortSignal.timeout(20000),
        });
        out.search_downurl = (await r7.text()).slice(0, 300);
      }
    } catch (e) { out.search_err = String(e); }
  }
  return json(out);
}

/** 播放埋点查询：最近 50 条（用于定位拖动卡顿走的是哪条路径） */
