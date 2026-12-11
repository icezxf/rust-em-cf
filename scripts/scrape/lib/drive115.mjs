#!/usr/bin/env node
/**
 * 115 开放平台客户端（刮削子系统用）
 *
 * 与 scripts/sync-115.mjs 的区别：
 *   - sync-115.mjs 只**读**（列目录 / 取直链）
 *   - 本文件补上**写**：移动 / 改名 / 建目录 / 上传（NFO 与图片要靠它回传网盘）
 *
 * 凭据来源与 sync-115.mjs 完全一致（同一套 GitHub Secrets，不要另建）：
 *   V115_ACCESS_TOKEN / V115_REFRESH_TOKEN / V115_UID / V115_APPID
 *
 * 风控：所有 115 API 调用共用一个令牌桶（默认 1 QPS），对齐 QMS 的
 *   DefaultUploadThreads=1 / FileDetailThreads=1（models/settings.go:20-33）
 *   与 sync-115.mjs:31 的 FILE_DELAY=1000。
 *
 * 接口依据（QMS backend/internal/v115open）：
 *   列目录   GET  /open/ufile/files          fs.go
 *   取直链   POST /open/ufile/downurl
 *   移动     POST /open/ufile/move           fs.go:363  (file_ids, to_cid)
 *   改名     POST /open/ufile/update         fs.go:339  (file_id, file_name)
 *   建目录   POST /open/folder/add           fs.go:505  (file_name, pid)
 *   上传初始化 POST /open/upload/init        upload_session.go:143-158
 *                (file_name, file_size, target=U_1_<cid>, fileid=sha1, preid=前128KiB的sha1, topload=0)
 *   上传凭证 GET  /open/upload/get_token     upload.go:336
 *   上传续传 POST /open/upload/resume        upload.go:393
 *
 * 注意：**上传是唯一没在真实账号上验证过的路径**，先用 scripts/scrape 里的探针脚本手动验证。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { v115Fetch, v115Cooldown, isRateLimited } from '../../lib/v115-client.mjs';
import path from 'node:path';

const OPEN_API = 'https://proapi.115.com';
const REFRESH_URL = 'https://passportapi.115.com/open/refreshToken';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
/** 115 的下载直链与 UA 绑定：申请直链和探测/下载必须用同一个 UA，否则 CDN 返回 403 */
export const DEFAULT_UA = UA;
const TOKEN_FAIL_CODES = new Set([40140123, 40140124, 40140125, 40140126]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 全进程共享的令牌桶：1 QPS 时就是「每次调用至少间隔 1000ms」 */
export class TokenBucket {
  constructor(qps = 1) {
    this.gap = Math.max(0, Math.floor(1000 / Math.max(0.1, qps)));
    this.last = 0;
  }
  async take() {
    const now = Date.now();
    const wait = this.last + this.gap - now;
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
  }
}

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex').toUpperCase();
}

export class Drive115 {
  /**
   * @param {object} opt
   * @param {string} opt.accessToken  必填
   * @param {string} [opt.refreshToken]
   * @param {string} [opt.uid]
   * @param {string} [opt.appid]
   * @param {number} [opt.qps]        默认 1
   * @param {string} [opt.stateFile]  token 刷新后落盘（与 sync-115 用同一个文件）
   * @param {boolean} [opt.verbose]
   */
  constructor(opt = {}) {
    this.token = opt.accessToken || '';
    this.refresh = opt.refreshToken || '';
    this.uid = opt.uid || '';
    this.account = opt.account || process.env.V115_ACCOUNT || process.env.SYNC_ACCOUNT || '';
    // 不设兜底账号：账号必须来自面板配置/环境变量。空账号会静默查到别的记录
    // （之前 115 里那个幽灵 'default' 账号就是这么来的）。
    if (!this.account) throw new Error('115 账号为空：请检查 scrape_config.paths[].account（不做 default 兜底）');
    this.appid = opt.appid || '100197303';
    this.stateFile = opt.stateFile || '';
    this.verbose = !!opt.verbose;
    this.bucket = new TokenBucket(opt.qps || 1);
    this.calls = 0;
    this.pathCache = new Map(); // '/a/b' -> cid
    if (!this.token) throw new Error('缺少 accessToken（V115_ACCESS_TOKEN）');
  }

  static fromEnv(env = process.env, opt = {}) {
    return new Drive115({
      accessToken: env.V115_ACCESS_TOKEN || '',
      refreshToken: env.V115_REFRESH_TOKEN || '',
      uid: env.V115_UID || '',
      account: env.V115_ACCOUNT || env.SYNC_ACCOUNT || '',
      appid: env.V115_APPID || '100197303',
      stateFile: env.V115_STATE_FILE || '',
      qps: Number(opt.qps || env.V115_QPS || 1),
      verbose: opt.verbose,
    });
  }

  log(...a) {
    if (this.verbose) console.log('  [115]', ...a);
  }
  /** 上传专项诊断：V115_UPLOAD_DEBUG=1 时输出（不依赖 verbose） */
  upDebug(...a) {
    if (process.env.V115_UPLOAD_DEBUG === '1') console.log('  [115-UPLOAD]', ...a);
  }

  /** 把刷新后的 token 写回 D1（drive_accounts 与 v115_auth 两处，单一口径） */
  async #persistTokens(expiresIn) {
    const dbId = process.env.CF_D1_DATABASE_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (!dbId || !token || !account) return;   // 本地无 D1 凭据时跳过
    const exp = Math.floor(Date.now() / 1000) + (Number(expiresIn) || 7200);
    const esc = (v) => String(v || '').replace(/'/g, "''");
    // 只写 drive_accounts（面板「网盘账号」= 单一数据源）；v115_auth 已废弃，不再写
    const sqls = [
      `UPDATE drive_accounts SET credentials = json_set(credentials,'$.access_token','${esc(this.token)}','$.refresh_token','${esc(this.refresh)}','$.expires_at',${exp}) WHERE driver='115'`,
    ];
    for (const sql of sqls) {
      try {
        await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${dbId}/query`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql }),
          signal: AbortSignal.timeout(20000),
        });
      } catch { /* 回写失败不影响本次运行 */ }
    }
    this.log('token 已回写 D1');
  }

  /** D1 跨进程刷新锁：同步/刮削/Worker 多进程并行时，避免同时轮换一次性 refresh_token */
  async #acquireRefreshLock(ttlSec = 60) {
    const dbId = process.env.CF_D1_DATABASE_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (!dbId || !token || !account) return 'nolock';
    const now = Math.floor(Date.now() / 1000);
    const sql = `INSERT INTO settings(key,value) VALUES('v115_refresh_lock:${this.account}','${now}')
      ON CONFLICT(key) DO UPDATE SET value='${now}'
      WHERE CAST(settings.value AS INTEGER) < ${now - ttlSec}`;
    try {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${dbId}/query`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql }),
        signal: AbortSignal.timeout(15000),
      });
      const j = await r.json();
      const changes = j?.result?.[0]?.meta?.changes ?? 0;
      return changes > 0 ? 'locked' : 'busy';
    } catch { return 'nolock'; }
  }

  /** 别人刷新过就直接用库里的新 token（避免重复轮换） */
  async #reloadFromD1() {
    const dbId = process.env.CF_D1_DATABASE_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (!dbId || !token || !account) return false;
    try {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${dbId}/query`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: `SELECT credentials FROM drive_accounts WHERE driver='115' AND name='${this.account.replace(/'/g, "''")}' LIMIT 1` }),
        signal: AbortSignal.timeout(15000),
      });
      const j = await r.json();
      const raw = j?.result?.[0]?.results?.[0]?.credentials;
      if (!raw) return false;
      const c = JSON.parse(raw);
      if (!c?.access_token || c.access_token === this.token) return false;
      this.token = c.access_token;
      if (c.refresh_token) this.refresh = c.refresh_token;
      this.log('token 已被其它进程刷新，直接复用');
      return true;
    } catch { return false; }
  }

  /** 单飞刷新：并发 401 只让一个请求去刷，其余等同一结果；30 秒冷却期不再重复刷 */
  async #ensureTokenRefresh() {
    if (this._refreshFlight) return this._refreshFlight;
    if (Date.now() < (this._refreshCooldown || 0)) return false;
    this._refreshFlight = (async () => {
      try {
        if (await this.#reloadFromD1()) return true;
        if (!(await this.#askWorkerRefresh())) return false;
        for (let i = 0; i < 10; i += 1) {
          await sleep(1000);
          if (await this.#reloadFromD1()) return true;
        }
        return false;
      } finally {
        this._refreshFlight = null;
        this._refreshCooldown = Date.now() + 30_000;
      }
    })();
    return this._refreshFlight;
  }

  /** 请 Worker 刷新 token（Worker 是唯一刷新方；CI 用共享密钥鉴权） */
  async #askWorkerRefresh() {
    const origin = process.env.PLAY_ORIGIN || 'https://re.icefire000.eu.org';
    const secret = process.env.CI_REFRESH_TOKEN || '';
    if (!secret) return false;
    try {
      const r = await fetch(`${origin}/api/115/refresh?account=${encodeURIComponent(this.account)}`, {
        method: 'POST',
        headers: { 'X-CI-Token': secret },
        signal: AbortSignal.timeout(30000),
      });
      const j = await r.json().catch(() => ({}));
      if (j && j.ok) { this.log('已请求 Worker 刷新 token'); return true; }
      this.log(`Worker 刷新返回异常: ${JSON.stringify(j).slice(0, 120)}`);
      return false;
    } catch (e) {
      this.log(`请求 Worker 刷新失败: ${(e.message || '').slice(0, 60)}`);
      return false;
    }
  }

  /** @deprecated 全局只有 Worker 能刷新 115 token；此方法保留但不再被调用 */
  async #refreshToken() {
    if (!this.refresh) throw new Error('115 token 失效且无 refresh_token，请重新授权');
    // 多进程并行时抢锁：拿不到就先等一会儿重读，别人刷过就不重复轮换
    const lock = await this.#acquireRefreshLock();
    if (lock === 'busy') {
      for (let i = 0; i < 6; i += 1) {
        await sleep(2000);
        if (await this.#reloadFromD1()) return;
      }
    }
    const r = await fetch(REFRESH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
      body: new URLSearchParams({ refresh_token: this.refresh }).toString(),
      signal: AbortSignal.timeout(30000),
    });
    const j = await r.json();
    if (String(j.state) !== '1' || !j.data?.access_token) {
      throw new Error('115 refresh_token 已失效，请重新授权');
    }
    this.token = j.data.access_token;
    this.refresh = j.data.refresh_token || this.refresh;
    // 刷新会**轮换** refresh_token：不回写的话，Worker / 播放侧那份就变成废的
    // （表现为播放 503「115 not authorized」、或 40140117 刷新过于频繁）
    await this.#persistTokens(j.data.expires_in);
    if (this.stateFile) {
      try {
        fs.writeFileSync(this.stateFile, JSON.stringify({
          token: this.token, refreshToken: this.refresh, uid: this.uid, appid: this.appid,
        }));
      } catch { /* 落盘失败不影响主流程 */ }
    }
    this.log('token 已刷新');
  }

  /**
   * 统一请求。返回 115 的 data 字段（无 data 时返回整个响应）。
   * 自动处理：令牌桶 / token 刷新 / 限流退避。
   */
  async api(endpoint, params = {}, method = 'GET', { maxRetry = 2 } = {}) {
    const q = new URLSearchParams(params);
    const isGet = method === 'GET';
    const url = isGet ? `${OPEN_API}${endpoint}?${q}` : `${OPEN_API}${endpoint}`;

    for (let attempt = 0; attempt <= maxRetry; attempt++) {
      await this.bucket.take();
      const init = {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': UA,
          ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
        },
        signal: AbortSignal.timeout(30000),
      };
      if (!isGet) init.body = q.toString();

      let j;
      try {
        const r = await v115Fetch(url, init);
        this.calls++;
        j = await r.json();
      } catch (e) {
        if (attempt >= maxRetry) throw new Error(`115 ${endpoint} 网络错误: ${e.message}`);
        await sleep(2000 * (attempt + 1));
        continue;
      }

      if (TOKEN_FAIL_CODES.has(j.code)) {
        // 单飞 + 冷却：并发/连续撞 401 时只允许一个去请求 Worker 刷新，
        // 避免「每秒十几次刷新请求」把 refresh_token 反复轮换、把 token 打死。
        if (await this.#ensureTokenRefresh()) continue;
        throw new Error(`115 token 失效且 Worker 未能刷新（${j.code}）：刷新冷却中或 Worker 未刷新，稍后重试`);
      }

      // 115 的业务错误码是 9900xx（参数错误/操作失败），不能当成"服务器繁忙"重试
      const bizError = typeof j.code === 'number' && j.code >= 990000;
      if (!bizError && (j.code === 770004 || j.code === 406 || j.code === 590031 || j.code >= 500)) {
        if (attempt < maxRetry) {
          const wait = 5000 * (attempt + 1);
          this.log(`${endpoint} 限流 ${j.code}，${wait / 1000}s 后重试`);
          await sleep(wait);
          continue;
        }
        throw new Error(`115 ${endpoint} 限流未恢复: ${j.code} ${j.message || ''}`);
      }

      // 115 的两种返回外壳：{state:true,data:…} 或 {code:200,data:…}；失败是 state:false
      if (j.state === false) {
        throw new Error(`115 ${endpoint} 失败: ${j.code ?? ''} ${j.message || ''}`.trim());
      }
      return j.data === undefined ? j : j.data;
    }
    throw new Error(`115 ${endpoint} 重试耗尽`);
  }

  // ---------- 读 ----------

  /** 列目录（自动翻页）。返回 [{name, fid, cid, isDir, pickcode, size}] */
  async listDir(cid = '0', { showDir = true, pageSize = 1000, maxPages = 200 } = {}) {
    const out = [];
    for (let page = 0; page < maxPages; page++) {
      const data = await this.api('/open/ufile/files', {
        cid: String(cid), show_dir: showDir ? '1' : '0',
        limit: String(pageSize), offset: String(page * pageSize),
      });
      const arr = Array.isArray(data) ? data : [];
      for (const e of arr) {
        out.push({
          name: e.fn || e.n || '',
          fid: e.fid || '',
          cid: e.cid || '',
          pickcode: e.pc || '',
          isDir: e.fc === '0' || e.fc === 0,
          size: Number(e.fs) || 0,
          // 115 列表带 sha1（上传时也是按 sha1 秒传）与 upt：
          // 有了它就能判断“同内容已存在”，避免每次重刮都删旧图再重传
          sha1: String(e.sha1 || '').toUpperCase(),
          mtime: Number(e.upt) || Number(e.uppt) || 0,
        });
      }
      if (arr.length < pageSize) break;
    }
    return out.filter((e) => e.name);
  }

  /** 按名字在目录里找（找不到返回 null） */
  async findInDir(cid, name) {
    const list = await this.listDir(cid);
    const key = String(name).toLowerCase();
    return list.find((e) => e.name.toLowerCase() === key) || null;
  }

  /** '/a/b/c' → cid；空串或 '/' → '0'。逐级列目录，结果缓存。 */
  async resolveDir(p, { create = false } = {}) {
    const parts = String(p || '').split('/').map((s) => s.trim()).filter(Boolean);
    let cid = '0';
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      if (this.pathCache.has(acc)) { cid = this.pathCache.get(acc); continue; }
      const hit = await this.findInDir(cid, part);
      if (hit && hit.isDir) {
        // 115 列表项里子目录的 ID 在 fid 上，cid 字段是空的（之前取 cid 导致传空 ID → 1001 参数错误）
        cid = hit.fid || hit.cid;
        if (!cid) throw new Error(`115 目录 ${acc} 拿不到 ID`);
      } else if (create) {
        cid = await this.mkdir(cid, part);
      } else {
        throw new Error(`115 目录不存在: ${acc}`);
      }
      this.pathCache.set(acc, cid);
    }
    return cid;
  }

  /** 文件直链（下载用） */
  async downurl(pickCode) {
    const data = await this.api('/open/ufile/downurl', { pick_code: pickCode }, 'POST');
    if (!data) throw new Error('115 downurl 返回空');
    // 兼容两种返回形态：{url:{url}} 或 {<fileid>:{url:...}}；url 本身也可能是 {url:'...'}
    const first = data.url ? data : Object.values(data)[0] || {};
    const raw = (first && first.url) || '';
    const url = typeof raw === 'string' ? raw : String((raw && raw.url) || '');
    if (!url) throw new Error('115 downurl 未返回 url');
    return url;
  }

  // ---------- 写 ----------

  /** 建目录，返回新 cid */
  async mkdir(parentCid, name) {
    const data = await this.api('/open/folder/add', { pid: String(parentCid), file_name: name }, 'POST');
    const cid = (data && (data.cid || data.file_id)) || '';
    if (!cid) throw new Error(`115 建目录失败: ${name}`);
    this.log(`mkdir ${name} -> ${cid}`);
    return String(cid);
  }

  /** 移动（fileIds 可以是字符串或数组），toCid 是目标目录 cid */
  async move(fileIds, toCid) {
    const ids = Array.isArray(fileIds) ? fileIds.join(',') : String(fileIds);
    const data = await this.api('/open/ufile/move', { file_ids: ids, to_cid: String(toCid) }, 'POST');
    this.log(`move ${ids} -> ${toCid} => ${JSON.stringify(data ?? true)}`);
    return data ?? true;
  }

  /** 改名：fileId 是 fid（不是 pickcode） */
  async rename(fileId, newName) {
    const data = await this.api('/open/ufile/update', { file_id: String(fileId), file_name: newName }, 'POST');
    this.log(`rename ${fileId} -> ${newName} => ${JSON.stringify(data ?? true)}`);
    return data ?? true;
  }

  // ---------- 上传 ----------

  /** 上传初始化。返回 115 原始调度结果（status=1 需要走 OSS，status=2 是秒传） */
  async uploadInit({ filePath, parentCid, pickCode = '', signKey = '', signVal = '' }) {
    const buf = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);
    const params = {
      file_name: fileName,
      file_size: String(buf.length),
      target: `U_1_${parentCid}`,
      fileid: sha1(buf),
      preid: sha1(buf.subarray(0, Math.min(buf.length, 128 * 1024))),
      topload: '0',
    };
    if (pickCode) params.pick_code = pickCode;
    if (signKey && signVal) { params.sign_key = signKey; params.sign_val = signVal; }
    const data = await this.api('/open/upload/init', params, 'POST');
    this.log(`uploadInit ${fileName} status=${data && data.status}`);
    this.upDebug(`uploadInit ${fileName} status=${data && data.status} bucket=${data?.bucket || ''} obj=${String(data?.object || '').slice(0, 16)} cb=${data?.callback ? '有' : '无'}`);
    return { data, fileName, buf };
  }

  /** 上传凭证（ali-oss 需要） */
  async uploadToken() {
    const data = await this.api('/open/upload/get_token', {}, 'GET');
    const arr = Array.isArray(data) ? data[0] : data;
    if (!arr || !(arr.AccessKeyId || arr.access_key_id)) {
      throw new Error(`115 upload/get_token 返回异常（keys=${Object.keys(arr || {}).join(',')}）`);
    }
    // 字段名兼容：115 文档是首字母大写，部分环境返回下划线写法
    const pick = (...names) => names.map((n) => arr[n]).find((v) => v) || '';
    const tok = {
      Endpoint: pick('Endpoint', 'endpoint', 'end_point'),
      AccessKeyId: pick('AccessKeyId', 'access_key_id', 'AccessKeyID'),
      AccessKeySecret: pick('AccessKeySecret', 'access_key_secret', 'AccessKeySecrett', 'access_key_secrett'),
      SecurityToken: pick('SecurityToken', 'security_token', 'SessionToken'),
    };
    // 诊断：打印 STS 关键元信息（脱敏：AK 只留前缀，有效期完整，绝不打印密钥/token 值）
    const exp = pick('Expiration', 'expiration', 'expire');
    const akPrefix = String(tok.AccessKeyId || '').slice(0, 12);
    const stsLen = String(tok.SecurityToken || '').length;
    this.upDebug(`upload/get_token: ep=${tok.Endpoint || '(空)'} ak=${akPrefix}… sk=${tok.AccessKeySecret ? '有' : '无'} stsLen=${stsLen} exp=${exp || '(无)'}`);
    return tok;
  }

  /**
   * 上传一个文件到 parentCid。
   * 返回 { fileId, status, mode }，mode ∈ 'instant' | 'oss'
   *
   * 秒传（status=2）：115 已有同 sha1 文件，直接返回 file_id，不需要传字节。
   * 普通上传（status=1）：需要 OSS（依赖 ali-oss，已在真实 115 账号验证通过）。
   */
  async uploadFile({ filePath, parentCid, pickCode = '' }) {
    const { data, buf, fileName } = await this.uploadInit({ filePath, parentCid, pickCode });
    const status = Number(data && data.status);

    if (status === 2) return { fileId: data.file_id || '', status, mode: 'instant' };
    if (status === 6 || status === 8) throw new Error(`115 上传签名失败(status=${status})`);
    if (status !== 1) throw new Error(`115 upload/init 未知状态: ${status} ${JSON.stringify(data)}`);

    const token = await this.uploadToken();
    const callback = normalizeCallback(data.callback);
    const { default: OSS } = await import('ali-oss').catch(() => {
      throw new Error('需要 ali-oss：npm i --no-save ali-oss（或在 workflow 里安装）');
    });

    let endpoint = String(token.Endpoint || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (!endpoint) {
      // 115 的 OSS 固定在深圳；没拿到 endpoint 时用默认值兜底
      endpoint = 'oss-cn-shenzhen.aliyuncs.com';
      this.log('upload/get_token 没给 endpoint，回退 oss-cn-shenzhen.aliyuncs.com');
    }
    const region = (endpoint.match(/oss-[a-z0-9-]+/) || ['oss-cn-shenzhen'])[0];
    const client = new OSS({
      region,
      endpoint: `https://${endpoint}`,
      accessKeyId: token.AccessKeyId,
      accessKeySecret: token.AccessKeySecret,
      stsToken: token.SecurityToken,
      bucket: data.bucket,
      secure: true,
    });

    const headers = {};
    if (callback) {
      headers['x-oss-callback'] = Buffer.from(callback.callback).toString('base64');
      if (callback.callbackVar) {
        headers['x-oss-callback-var'] = Buffer.from(callback.callbackVar).toString('base64');
      }
    }
    // 小文件（NFO/JPG）单次 PUT 即可；OSS 单 PUT 上限 5GB
    let res;
    try {
      res = await client.put(String(data.object), buf, { headers });
    } catch (e) {
      // OSS 上传失败诊断：doc 化错误字段，便于对比「昨天成功/今天失败」的运行时差异
      this.upDebug(`upload ${fileName} OSS 失败: code=${e.code} ec=${e.ecCode} status=${e.status} requestId=${e.requestId} host=${e.hostId} ` +
        `obj=${String(data.object || '').slice(0, 16)} bucket=${data.bucket || ''} cb=${headers['x-oss-callback'] ? '有' : '无'} cbVar=${headers['x-oss-callback-var'] ? '有' : '无'}`);
      throw e;
    }
    const fileId = pickFileId(res) || (data.file_id || '');
    this.upDebug(`upload ${fileName} ok fileId=${fileId || '(见 callback)'} obj=${String(data.object || '').slice(0, 16)}`);
    return { fileId, status, mode: 'oss', raw: res };
  }

  /** 上传续传（OSS 分片中断后 115 要求调一次），仅在直接 PUT 失败时用 */
  async uploadResume({ pickCode, filePath, signKey = '', signVal = '' }) {
    const buf = fs.readFileSync(filePath);
    const params = {
      pick_code: String(pickCode),
      fileid: sha1(buf),
      preid: sha1(buf.subarray(0, Math.min(buf.length, 128 * 1024))),
    };
    if (signKey && signVal) { params.sign_key = signKey; params.sign_val = signVal; }
    return this.api('/open/upload/resume', params, 'POST');
  }
}

/** 115 的 callback 可能是对象也可能是 JSON 字符串，也可能键名是 Callback */
function normalizeCallback(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  const cb = obj.callback || obj.Callback || '';
  const cv = obj.callback_var || obj.callbackVar || obj.CallbackVar || '';
  if (!cb) return null;
  return { callback: cb, callbackVar: cv };
}

function pickFileId(res) {
  if (!res) return '';
  const cand = [res.file_id, res.fileId, res.fid, res.data && res.data.file_id];
  for (const c of cand) if (c) return String(c);
  // OSS callback 的返回体是 Buffer（形如 {state,data:{file_id,pick_code}}），需要先解析
  try {
    let body = res.res && res.res.data ? res.res.data : null;
    if (body && (Buffer.isBuffer(body) || body instanceof Uint8Array)) body = JSON.parse(Buffer.from(body).toString('utf8'));
    if (typeof body === 'string') body = JSON.parse(body);
    const d = (body && (body.data || body)) || {};
    const id = d.file_id || d.fileId || d.pick_code;
    if (id) return String(id);
  } catch { /* ignore */ }
  return '';
}

export { sha1 };
