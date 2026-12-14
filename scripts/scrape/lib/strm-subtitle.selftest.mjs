/**
 * 多分片字幕旁挂自检：
 * 每片 strm 必须带上自己那份 cdN.zh.srt（Emby 按 <片名>.strm 找同名 srt）。
 * 回归：organize.mjs 以前只有 k===0 传 subBuffers，cd2 的 strm 旁没有字幕。
 * 这里用 writeStrmFile 直接验证「单片只写自己字幕」的写入契约。
 */
import fs from 'node:fs';
import path from 'node:path';

// import ops/paths 之前设好环境变量：LAYOUT 在 import 时就固定了，设晚了不生效。
process.env.MEDIA_BACKEND = 'repo';
process.env.REPO_ROOT = '/tmp/rxw-strm-selftest';
const root = process.env.REPO_ROOT;
fs.rmSync(root, { recursive: true, force: true });

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; console.log(`  ✗ ${name}`); } };

const { writeStrmFile } = await import('./ops.mjs');   // 动态 import：确保环境变量已设好
const base = '片/测试/SSNI-658-4K';
const extraCd1 = { 'SSNI-658-4K-cd1.zh.srt': Buffer.from('SUB1') };
const extraCd2 = { 'SSNI-658-4K-cd2.zh.srt': Buffer.from('SUB2') };
// 模拟两片各自写自己的字幕（与修复后的 organize.mjs 行为一致）
await writeStrmFile({}, 'repo', '', '片/测试/SSNI-658-4K-cd1.mkv', 'http://x/c1', {}, base, extraCd1);
await writeStrmFile({}, 'repo', '', '片/测试/SSNI-658-4K-cd2.mkv', 'http://x/c2', {}, base, extraCd2);

const dir = path.join(root, 'strm', 'repo', '片', '测试');
const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
ok('cd1 字幕写入', files.includes('SSNI-658-4K-cd1.zh.srt'));
ok('cd2 字幕写入', files.includes('SSNI-658-4K-cd2.zh.srt'));
ok('cd1 strm 写入', files.includes('SSNI-658-4K-cd1.strm'));
ok('cd2 strm 写入', files.includes('SSNI-658-4K-cd2.strm'));

fs.rmSync(root, { recursive: true, force: true });
console.log(`strm-subtitle 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
