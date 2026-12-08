import type { Env } from "./types";

/** 触发 GitHub Actions 工作流（三处面板入口共用；统一错误信息与超时） */
export interface DispatchResult {
  ok: boolean;
  status: number;
  error?: string;
}

export async function dispatchWorkflow(
  env: Env,
  opts: { wf: string; inputs?: Record<string, unknown>; repo?: string; branch?: string },
): Promise<DispatchResult> {
  const token = env.GH_TOKEN;
  if (!token) return { ok: false, status: 0, error: "GH_TOKEN 未配置" };
  const repo = opts.repo || env.MEDIA_REPO || "icezxf/rust-em-cf";
  const branch = opts.branch || env.MEDIA_BRANCH || "main";
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${opts.wf}/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "rust-em-cf",
      },
      body: JSON.stringify({ ref: branch, inputs: opts.inputs || {} }),
      signal: AbortSignal.timeout(20000),
    });
    if (r.status === 204) return { ok: true, status: 204 };
    const text = await r.text().catch(() => "");
    let msg = text.slice(0, 200);
    try {
      const j = JSON.parse(text) as { message?: string; errors?: Array<{ message?: string }> };
      const extra = (j.errors || []).map((e) => e.message).filter(Boolean).join("; ");
      msg = [j.message, extra].filter(Boolean).join(": ") || msg;
    } catch { /* 非 JSON 就保留原文 */ }
    return { ok: false, status: r.status, error: msg || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}
