/**
 * 139（移动云盘）直连驱动 —— 完整实现（list / mkdir / rename / move / remove / upload）。
 *
 * 为什么不走 OpenList：CF Worker 版的 139 驱动 put/move/copy 是空实现
 * （OpenListTeam/OpenList-Worker src/backend/drivers/139/driver.ts 里只 console.warn）。
 * 这里直接调 139 个人云 API，全部经实测（15B 文件真实落地、移动任务 Succeed）。
 *
 * 凭据：环境变量 V139_AUTHORIZATION（可带 Basic 前缀），或从 D1 drive_accounts 读取。
 *
 * 四个已踩平的坑：
 *   1. 请求头不全会报 04000003：必须 mcloud-version 7.14.0 + 完整 x-yun-client-info
 *   2. 移动/删除的目标必须是目录 fileId，传路径会报 04000010 资源不存在
 *   3. 移动是异步任务：返回 taskId，要轮询 /task/get 到 taskInfo.status === Succeed
 *   4. 上传收尾 /file/complete 必须带 contentHashAlgorithm: 'SHA256'
 */
import crypto from 'node:crypto';

const BASE = 'https://personal-kd-njs.yun.139.com/hcy';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';

const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const goEscape = (s) => encodeURIComponent(s)
  .replace(/!/g, '%21').replace(/\*/g, '%2A').replace(/'/g, '%27')
  .replace(/\(/g, '%28').replace(/\)/g, '%29');
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

function randomStr(n = 16) {
  const CH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < n; i++) s += CH[Math.floor(Math.random() * CH.length)];
  return s;
}

/** 手机号：从 authorization base64 里解出来（pc:136…:token） */
function phoneFromAuth(auth) {
  try {
    const decoded = Buffer.from(auth.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
    const m = decoded.split(':');
    return m.length > 1 ? m[1] : '';
  } catch { return ''; }
}

export async function make139Driver({ authorization, logger = console } = {}) {
  const auth = String(authorization || process.env.V139_AUTHORIZATION || '').replace(/^Basic\s+/i, '').trim();
  if (!auth) throw new Error('139 驱动缺少凭据（V139_AUTHORIZATION）');
  const phone = phoneFromAuth(auth);
  if (!phone) throw new Error('139 凭据解析不出手机号');

  /** mcloud-sign：用 getDisk 格式 body 计算（不是实际请求 body） */
  function signFor(catalogId) {
    const ts = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const rand = randomStr(16);
    const body = {
      catalogID: catalogId || '/', sortDirection: 1, startNumber: 1, endNumber: 100,
      filterType: 0, catalogSortType: 0, contentSortType: 0,
      commonAccountInfo: { account: phone, accountType: 1 },
    };
    const enc = goEscape(JSON.stringify(body)).split('').sort().join('');
    const hash = md5(md5(b64(enc)) + md5(`${ts}:${rand}`)).toUpperCase();
    return `${ts},${rand},${hash}`;
  }

  async function call(path, body, signCatalog = '/') {
    const headers = {
      Accept: 'application/json, text/plain, */*',
      Authorization: `Basic ${auth}`,
      'CMS-DEVICE': 'default',
      'Content-Type': 'application/json;charset=UTF-8',
      'Inner-Hcy-Router-Https': '1',
      Caller: 'web',
      'mcloud-channel': '1000101',
      'mcloud-client': '10701',
      'mcloud-route': '001',
      'mcloud-sign': signFor(signCatalog),
      'mcloud-version': '7.14.0',
      Origin: 'https://yun.139.com',
      Referer: 'https://yun.139.com/w/',
      'User-Agent': UA,
      'x-DeviceInfo': '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||',
      'x-huawei-channelSrc': '10000034',
      'x-inner-ntwk': '2',
      'x-m4c-caller': 'PC',
      'x-m4c-src': '10002',
      'x-SvcType': '1',
      'x-yun-api-version': 'v1',
      'x-yun-app-channel': '10000034',
      'x-yun-channel-source': '10000034',
      'x-yun-client-info': '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||',
      'x-yun-module-type': '100',
      'x-yun-svc-type': '1',
    };
    // 重试两类瞬时故障，不能让整批任务因此跳过：
    //  1) 网络抖动：139 偶发 fetch failed / 超时
    //  2) 业务瞬时错误：[04000014] 系统服务调用错误(00010014) —— 139 服务端偶发，
    //     同一请求重试即可成功（2026-12-25 电影批 5 条 /file/list、/file/create 04000014
    //     一次就判失败，实际重试可过）。其它业务码（如 04000010 资源不存在）不重试。
    const TRANSIENT_CODES = new Set(['04000014']);
    let lastErr = '';
    for (let attempt = 0; attempt < 8; attempt++) {
      let r;
      try {
        r = await fetch(`${BASE}${path}`, {
          method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
        });
      } catch (e) {
        lastErr = `139 ${path} 网络失败: ${e instanceof Error ? e.message : String(e)}`;
        if (attempt < 7) await new Promise((res) => setTimeout(res, 2500 * (attempt + 1)));   // 最长约 70s
        continue;
      }
      const text = await r.text();
      let j;
      try { j = JSON.parse(text); } catch { throw new Error(`139 ${path} 返回非 JSON: ${text.slice(0, 120)}`); }
      const code = String(j.code);
      if (code === '0000') return j.data;
      const msg = `139 ${path} 失败 [${code}]: ${j.desc || j.message || ''}`;
      if (!TRANSIENT_CODES.has(code)) throw new Error(msg);
      lastErr = msg;
      if (attempt < 7) await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
    }
    throw new Error(lastErr || `139 ${path} 失败`);
  }

  /** 列出目录（自动翻页），返回统一 Entry */
  async function listDir(handle) {
    const parent = handle || '/';
    const out = [];
    let cursor = '';
    for (let page = 0; page < 100; page++) {
      const data = await call('/file/list', {
        parentFileId: parent,
        pageInfo: { pageCursor: cursor, pageSize: 500 },   // 实测单页可 >100
        orderBy: 'updated_at', orderDirection: 'DESC',
      }, parent);
      for (const it of (data?.items || [])) {
        out.push({
          name: String(it.name || it.catalogName || ''),
          isDir: String(it.type || '').toLowerCase() === 'folder',
          id: String(it.fileId || it.catalogId || ''),
          handle: String(it.type || '').toLowerCase() === 'folder' ? String(it.fileId || it.catalogId || '') : undefined,
          size: Number(it.size) || 0,
          mtime: Number(it.updatedAt ?? it.updateTime ?? it.utime ?? 0) || 0,
        });
      }
      cursor = String(data?.nextPageCursor || '');
      if (!cursor) break;
    }
    return out.filter((e) => e.name);
  }

  /** 路径 → 目录 fileId（逐级按名字找） */
  async function resolveDir(p) {
    // 兼容 //测试/xxx 这种重复斜杠（浏览器选择器可能生成）
    const parts = String(p || '').replace(/\/{2,}/g, '/').split('/').map((s) => s.trim()).filter(Boolean);
    let id = '/';
    for (const part of parts) {
      const list = await listDir(id);
      const hit = list.find((e) => e.isDir && e.name === part);
      if (!hit) throw new Error(`139 目录不存在: ${part}`);
      id = hit.id;
    }
    return id;
  }

  /** 等异步任务完成（移动/复制/删除都可能异步）。
   *  返回 true 才算真正落定；明确失败或超时一律抛错，调用方必须据此中止后续步骤
   *  （否则 move 没成功却继续上传 sidecar、删源目录 → 视频丢失，2026-12-16 实测）。 */
  async function waitTask(taskId, { tries = 20, interval = 1500 } = {}) {
    if (!taskId) {
      // 没有 taskId：139 有时会同步完成而不给任务号。保守起见不抛错，但打日志留痕，
      // 由调用方 move/copy 自己用「目标目录二次列目录」校验是否真到位。
      logger.log('[139] 异步任务无 taskId（按同步处理，调用方需校验结果）');
      return false;
    }
    for (let i = 0; i < tries; i++) {
      await new Promise((r) => setTimeout(r, interval));
      const d = await call('/task/get', { taskId }, '/').catch(() => null);
      const st = String(d?.taskInfo?.status || d?.status || '');
      if (/^succeed$/i.test(st)) return true;
      if (/^(fail|failed|error)$/i.test(st)) throw new Error(`139 异步任务失败: ${st}`);
    }
    throw new Error(`139 异步任务轮询超时（未确认成功）: ${taskId}`);
  }

  return {
    kind: '139',
    capabilities: { list: true, move: true, copy: true, rename: true, mkdir: true, upload: true, remove: true },

    resolveDir,
    listDir,

    async mkdir(parentId, name) {
      const d = await call('/file/create', { parentFileId: parentId || '/', name: String(name), type: 'folder' }, parentId || '/');
      return String(d?.fileId || d?.id || '');
    },

    /** 移动：目标必须传目录 fileId；返回后等异步任务落定，并校验文件确已到达目标。
     *  139 网络抖动时 batchMove 可能返回 taskId 但任务没真执行；不校验会导致
     *  上层继续上传 sidecar + 删源目录 → 视频丢失（2026-12-16 实测）。 */
    async move(items, destDirId) {
      const ids = items.map((x) => (typeof x === 'string' ? x : x.id)).filter(Boolean);
      if (!ids.length) return 0;
      // 移动前先记目标目录文件数，移动后比对（含无 taskId 的同步完成场景）
      let before = -1;
      try { before = (await listDir(destDirId)).filter((x) => !x.isDir).length; } catch { /* 列不到就跳过数量校验 */ }
      const d = await call('/file/batchMove', { fileIds: ids, toParentFileId: destDirId }, '/');
      const confirmed = await waitTask(d?.taskId || d?.taskInfo?.taskId);
      if (confirmed === false || before >= 0) {
        // 无论有无 taskId，都二次列目标确认文件数增加（多文件移动至少 +1）
        try {
          const after = (await listDir(destDirId)).filter((x) => !x.isDir).length;
          if (before >= 0 && after <= before) {
            throw new Error(`139 移动未生效：目标目录文件数 ${before}→${after}，中止以避免删除源视频`);
          }
        } catch (e) {
          if (/移动未生效/.test(String(e.message))) throw e;
          // 二次列目录本身失败：只在「任务确认失败」时才抛，避免误伤同步成功
          if (confirmed === false) throw new Error(`139 移动后无法校验目标目录，且任务未确认成功，中止`);
        }
      }
      return ids.length;
    },

    /** 复制（139 /file/batchCopy，参数同 batchMove） */
    async copy(items, destDirId) {
      const ids = items.map((x) => (typeof x === 'string' ? x : x.id)).filter(Boolean);
      if (!ids.length) return 0;
      const d = await call('/file/batchCopy', { fileIds: ids, toParentFileId: destDirId }, '/');
      await waitTask(d?.taskId || d?.taskInfo?.taskId);
      return ids.length;
    },

    async rename(fileId, newName) {
      await call('/file/update', { fileId: String(fileId), name: String(newName) }, '/');
    },

    /** 删除：传 [{id}] 或 id 字符串；走回收站 */
    async remove(items) {
      const ids = items.map((x) => (typeof x === 'string' ? x : x.id)).filter(Boolean);
      if (!ids.length) return 0;
      const d = await call('/recyclebin/batchTrash', { fileIds: ids }, '/');
      await waitTask(d?.taskId || d?.taskInfo?.taskId);
      return ids.length;
    },

    /** 上传新文件：create → PUT 预签名 → /file/complete（必须带 hash 算法） */
    async upload(dirId, fileName, buf) {
      const hash = sha256(buf);
      const created = await call('/file/create', {
        parentFileId: dirId || '/', name: String(fileName), type: 'file',
        contentHash: hash, contentHashAlgorithm: 'SHA256',
        contentType: 'application/octet-stream', size: buf.length,
        fileRenameMode: 'auto_rename',
        partInfos: [{ partNumber: 1, partSize: buf.length, parallelHashCtx: { partOffset: 0 } }],
      }, dirId || '/');

      const fileId = String(created?.fileId || '');
      const uploadUrl = created?.partInfos?.[0]?.uploadUrl || '';
      if (created?.rapidUpload) {
        logger.log(`[139] ${fileName} 秒传完成`);
        return { fileId, mode: 'rapid' };
      }
      if (!uploadUrl) throw new Error(`139 上传未拿到 uploadUrl（${fileName}）`);

      const put = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Length': String(buf.length), 'Content-Type': 'application/octet-stream' },
        body: buf, signal: AbortSignal.timeout(120000),
      });
      if (!put.ok) throw new Error(`139 OSS PUT 失败: HTTP ${put.status}`);

      await call('/file/complete', {
        fileId, uploadId: created.uploadId, contentHash: hash,
        contentHashAlgorithm: 'SHA256', size: buf.length,
      }, dirId || '/');
      return { fileId, mode: 'oss' };
    },

    /** 取下载直链（供 ffprobe 探测 / 播放用） */
    async directUrl(fileId) {
      const d = await call('/file/getDownloadUrl', { fileId: String(fileId) }, '/');
      return String(d?.cdnUrl || d?.url || d?.downloadUrl || '');
    },

    async close() {},
  };
}
