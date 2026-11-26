//! 通过 GitHub REST API 加密更新仓库 Actions Secrets。
//! GitHub 要求用 libsodium sealed box 对 secret 值加密后提交。

import nacl from "tweetnacl";
// 该包在 ESM 下导出挂在 default 上，兼容两种形态
import sealedboxNs from "tweetnacl-sealedbox-js";
const sealedbox = (sealedboxNs as unknown as { seal: (m: Uint8Array, k: Uint8Array) => Uint8Array }).seal
  ? sealedboxNs
  : (sealedboxNs as unknown as { default: typeof sealedboxNs }).default;

const API = "https://api.cloudflare.com"; // 占位，实际用 api.github.com
const GITHUB_API = "https://api.github.com";

function b64ToU8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function u8ToB64(u8: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s);
}

/** 更新仓库的一个 Actions Secret（需要 GH_TOKEN 有 repo 权限） */
export async function setRepoSecret(
  token: string,
  repo: string,
  name: string,
  value: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "rust-em-cf",
      "Content-Type": "application/json",
    };
    // 1) 取仓库公钥
    const keyRes = await fetch(`${GITHUB_API}/repos/${repo}/actions/secrets/public-key`, {
      headers, signal: AbortSignal.timeout(15000),
    });
    if (!keyRes.ok) return { ok: false, error: `获取公钥失败: HTTP ${keyRes.status}` };
    const keyData = await keyRes.json() as { key: string; key_id: string };
    const publicKey = b64ToU8(keyData.key);

    // 2) sealed box 加密值
    const encrypted = sealedbox.seal(new TextEncoder().encode(value), publicKey);
    const encryptedB64 = u8ToB64(encrypted);

    // 3) PUT secret
    const putRes = await fetch(`${GITHUB_API}/repos/${repo}/actions/secrets/${name}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ encrypted_value: encryptedB64, key_id: keyData.key_id }),
      signal: AbortSignal.timeout(15000),
    });
    if (!putRes.ok) {
      const text = await putRes.text();
      return { ok: false, error: `写入 Secret 失败: HTTP ${putRes.status} ${text.slice(0, 120)}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}
