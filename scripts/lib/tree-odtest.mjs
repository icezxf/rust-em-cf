/**
 * OneDrive 后端往返自检（需要 ONEDRIVE_* 凭据 + ONEDRIVE_DEST）：
 *   ONEDRIVE_DEST=_odtest LIBRARY_TARGET=onedrive node scripts/lib/tree-odtest.mjs
 * 由 .github/workflows/odtest.yml 调用；默认跑完清理掉测试文件。
 */
import { openTree } from './tree.mjs';

const tree = openTree({ target: 'onedrive' });
const dir = `probe_${Date.now()}`;
const file = `${dir}/a/b/hello.strm`;
const body = `https://example.com/odtest.m3u8\n${Date.now()}\n`;
let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass++; console.log(`✓ ${label}`); }
  else { console.error(`✗ ${label} ${extra}`); process.exitCode = 1; }
};

console.log(`根目录: ${tree.root}｜测试子目录: ${dir}`);
try {
  await tree.write(file, body);
  ok(await tree.exists(file), '写入后 exists');
  const back = await tree.read(file);
  ok(back && back.toString().trim() === body.trim(), '读回内容一致', back ? `实际: ${back.toString().slice(0, 60)}` : '读回 null');
  const st = await tree.stat(file);
  ok(st && st.size > 0, 'stat 有大小', JSON.stringify(st));
  const l1 = await tree.list(dir);
  ok(l1.length === 1 && l1[0].dir && l1[0].name === 'a', 'list 顶层目录', JSON.stringify(l1));
  const l2 = await tree.list(`${dir}/a/b`);
  ok(l2.length === 1 && !l2[0].dir && l2[0].name === 'hello.strm', 'list 深层文件', JSON.stringify(l2));

  // 第二次写同一个文件：应覆盖而不是报错
  await tree.write(file, body.replace('odtest', 'odtest2'));
  const back2 = await tree.read(file);
  ok(back2 && back2.toString().includes('odtest2'), '重复写同一路径（覆盖）');

  if (process.env.KEEP !== 'true') {
    ok(await tree.remove(file), '删除文件');
    ok(!(await tree.exists(file)), '删除后 exists=false');
    await tree.remove(`${dir}/a/b`).catch(() => {});
    await tree.remove(`${dir}/a`).catch(() => {});
    await tree.remove(dir).catch(() => {});
  } else {
    console.log(`（KEEP=true，保留 ${dir}）`);
  }
  console.log(pass >= 6 ? `✓ OneDrive 后端往返通过：${pass} 项` : '未全部通过');
} catch (e) {
  console.error('✗ 失败：' + e.message);
  process.exitCode = 1;
}
