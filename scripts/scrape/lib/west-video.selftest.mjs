/**
 * west 目录型候选找主视频自检。
 * 回归背景：2026-12-14 欧美源目录变成「4 个子目录 / 0 个散落视频」后，
 * west 只对 !c.isDir 探测 → 分辨率空 → 命名模板 {resolution} 层和 -6K 后缀全丢。
 */
import { findMainVideo } from './west.mjs';

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; console.log(`  ✗ ${name}`); } };

// mock drive：dirs = { dirId: [entries] }
const mkDrive = (dirs) => ({
  listDir: async (id) => dirs[id] || [],
});

// ① 目录里直接有视频
{
  const d = mkDrive({ d1: [{ name: 'VR Bangers-20180704-6K.mp4', id: 'v1', isDir: false }] });
  const v = await findMainVideo(d, 'd1');
  ok('目录内直接找到视频', v && v.id === 'v1' && v.name.includes('-6K.mp4'));
}

// ② 视频在子目录里（嵌套 2 层）
{
  const d = mkDrive({
    d1: [{ name: 'sub', id: 'd2', isDir: true }],
    d2: [{ name: 'movie.mp4', id: 'v2', isDir: false }],
  });
  const v = await findMainVideo(d, 'd1');
  ok('嵌套子目录找到视频', v && v.id === 'v2');
}

// ③ 多分片按 cdN 排序取 cd1
{
  const d = mkDrive({
    d1: [
      { name: 'X-cd3.mp4', id: 'v3', isDir: false },
      { name: 'X-cd1.mp4', id: 'v1', isDir: false },
      { name: 'X-cd2.mp4', id: 'v2', isDir: false },
    ],
  });
  const v = await findMainVideo(d, 'd1');
  ok('多分片取 cd1', v && v.id === 'v1');
}

// ④ 完全没有视频 → null（调用方应保持 probeId 空，不崩）
{
  const d = mkDrive({ d1: [{ name: 'poster.jpg', id: 'f1', isDir: false }] });
  const v = await findMainVideo(d, 'd1');
  ok('无视频返回 null', v === null);
}

// ⑤ listDir 抛错 → null（不崩）
{
  const d = { listDir: async () => { throw new Error('boom'); } };
  const v = await findMainVideo(d, 'd1');
  ok('listDir 抛错返回 null', v === null);
}

// ⑥ 非视频扩展名不被误认（.srt / .nfo / .jpg）
{
  const d = mkDrive({ d1: [{ name: 'sub.srt', id: 's1', isDir: false }, { name: 'a.nfo', id: 'n1', isDir: false }] });
  const v = await findMainVideo(d, 'd1');
  ok('非视频文件不误认', v === null);
}

console.log(`west-video 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
