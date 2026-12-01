import { OPENLIST_URL, OPENLIST_USER, OPENLIST_PASS } from "./constants";
import type { Env } from "./types";

export interface AlistEntry {
  name: string;
  is_dir: boolean;
  size: number;
  modified?: string;
}

interface AlistResponse<T> {
  code: number;
  message?: string;
  data?: T;
}

export class Alist {
  constructor(private base: string, private token: string) {}
  tokenForApi(): string { return this.token; }

  private static cachedToken = "";
  private static cachedAt = 0;
  private static readonly TOKEN_TTL = 6 * 3600 * 1000; // 6 小时

  /** token 失效时清掉缓存，下次强制重新登录 */
  static resetToken(): void {
    Alist.cachedToken = "";
    Alist.cachedAt = 0;
  }

  static async fromEnv(_env: Env): Promise<Alist> {
    const url = OPENLIST_URL;
    if (!Alist.cachedToken || Date.now() - Alist.cachedAt > Alist.TOKEN_TTL) {
      const r = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: OPENLIST_USER, password: OPENLIST_PASS }),
      });
      const j = (await r.json()) as { code: number; message?: string; data?: { token: string } };
      if (j.code !== 200 || !j.data?.token) throw new Error(`openlist 登录失败: ${j.message || j.code}`);
      Alist.cachedToken = j.data.token;
      Alist.cachedAt = Date.now();
    }
    return new Alist(url.replace(/\/+$/, ""), Alist.cachedToken);
  }

  private headers(): HeadersInit {
    return {
      Authorization: this.token,
      "Content-Type": "application/json",
      "User-Agent": "cfem/0.1",
    };
  }

  getBase(): string {
    return this.base;
  }

  isDirectLink(url: string): boolean {
    try {
      const target = new URL(url);
      const base = new URL(this.base);
      return target.host === base.host && target.pathname.startsWith("/d/");
    } catch {
      return false;
    }
  }

  private absolute(raw: string): string {
    if (/^https?:\/\//i.test(raw)) return raw;
    return `${this.base}${raw.startsWith("/") ? "" : "/"}${raw}`;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.base}${path}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`AList ${path} 返回 HTTP ${response.status}`);
    }
    const payload = (await response.json()) as AlistResponse<T>;
    if (payload.code !== 200 || !payload.data) {
      throw new Error(`AList ${path} 失败: ${payload.message || payload.code}`);
    }
    return payload.data;
  }

  async list(path: string, page = 1, perPage = 200): Promise<{ entries: AlistEntry[]; total: number }> {
    const data = await this.post<{ content: AlistEntry[]; total: number }>("/api/fs/list", {
      path,
      password: "",
      page,
      per_page: perPage,
      refresh: false,
    });
    return { entries: data.content || [], total: data.total || 0 };
  }

  async stat(path: string): Promise<{ raw_url: string; size: number; is_dir: boolean; name: string }> {
    return this.post("/api/fs/get", { path, password: "" });
  }

  async rawUrl(path: string): Promise<string> {
    const data = await this.stat(path);
    return this.absolute(data.raw_url);
  }

  async readText(path: string): Promise<string> {
    const url = await this.rawUrl(path);
    const response = await fetch(url, { headers: { Authorization: this.token, "User-Agent": "cfem/0.1" } });
    if (!response.ok) throw new Error(`读取 ${path} 失败: HTTP ${response.status}`);
    return response.text();
  }

  async readBinary(path: string): Promise<Response> {
    const url = await this.rawUrl(path);
    return fetch(url, { headers: { Authorization: this.token, "User-Agent": "cfem/0.1" } });
  }
}
