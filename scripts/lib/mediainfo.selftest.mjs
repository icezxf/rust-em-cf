/**
 * toEmbyMediaInfo 杜比视界字段自检（纯函数，无 ffprobe/网络）。
 * 对齐标准 Emby/QMS：ExtendedVideoSubtype=DoviProfileXY、描述文本、DvBlSignalCompatibilityId。
 */
import { toEmbyMediaInfo } from './mediainfo.mjs';

let pass = 0;
const fails = [];
const eq = (label, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; return; }
  fails.push(`${label}\n  期望 ${w}\n  实际 ${g}`);
};

// 构造一段带 DOVI configuration record 的 ffprobe 输出
const dvStream = (profile, compat, extra = {}) => ({
  index: 0, codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160,
  pix_fmt: 'yuv420p10le', color_transfer: compat === 4 ? 'arib-std-b67' : 'smpte2084',
  color_space: 'bt2020nc', color_primaries: 'bt2020',
  side_data_list: [{
    side_data_type: 'DOVI configuration record',
    dv_profile: profile, dv_bl_signal_compatibility_id: compat,
    dv_version_major: 1, dv_level: 6, rpu_present_flag: 1, bl_present_flag: 1,
    ...extra,
  }],
});
const v = (profile, compat) => {
  const arr = toEmbyMediaInfo({ format: { size: '1000', duration: '10', bit_rate: '500000' }, streams: [dvStream(profile, compat)] });
  return arr[0].MediaSourceInfo.MediaStreams.find((s) => s.Type === 'Video');
};

// DV 8.1（最常见）
eq('DV8.1 subtype', v(8, 1).ExtendedVideoSubtype, 'DoviProfile81');
eq('DV8.1 描述', v(8, 1).ExtendedVideoSubTypeDescription, 'Profile 8.1');
eq('DV8.1 compat id', v(8, 1).DvBlSignalCompatibilityId, 1);
eq('DV8.1 range type', v(8, 1).VideoRangeType, 'DOVIWithHDR10');
eq('DV8.1 ext type', v(8, 1).ExtendedVideoType, 'DolbyVision');
// 核心回归：VideoRange 必须是 DolbyVision（旧代码写 HDR，客户端就只显示 HDR）
eq('DV8.1 VideoRange=DolbyVision', v(8, 1).VideoRange, 'DolbyVision');
eq('DV8.1 DisplayTitle 带 DV', v(8, 1).DisplayTitle.includes('DV'), true);
// flag 不全（rpu=0）→ 不当 DV，回落到普通 HDR10（不写 DV subtype，VideoRange=HDR）
const invRaw = toEmbyMediaInfo({ format: { size: '1000', duration: '10' }, streams: [dvStream(8, 1, { rpu_present_flag: 0 })] });
const invV = invRaw[0].MediaSourceInfo.MediaStreams.find((s) => s.Type === 'Video');
eq('flag不全 不写 subtype', invV.ExtendedVideoSubtype, undefined);
eq('flag不全 extType=Hdr10', invV.ExtendedVideoType, 'Hdr10');
eq('flag不全 VideoRange=HDR', invV.VideoRange, 'HDR');
// DV 8.4 (HLG 基流)
eq('DV8.4 subtype', v(8, 4).ExtendedVideoSubtype, 'DoviProfile84');
eq('DV5.0 subtype', v(5, 0).ExtendedVideoSubtype, 'DoviProfile50');
eq('DV5.0 描述', v(5, 0).ExtendedVideoSubTypeDescription, 'Profile 5.0');
eq('DV5.0 range type', v(5, 0).VideoRangeType, 'DOVI');
eq('DV7.6 subtype', v(7, 6).ExtendedVideoSubtype, 'DoviProfile76');
eq('DV10 subtype', v(10, 0).ExtendedVideoSubtype, 'DoviProfile100');
// 位深从 pix_fmt 兜底
eq('DV 位深', v(8, 1).BitDepth, 10);

// 视频流 BitRate 缺失时用容器码率兜底（Range 探测的4K片视频流无 bit_rate，否则客户端显示0）
const noStreamBr = toEmbyMediaInfo({
  format: { size: '1000', duration: '10', bit_rate: '15000000' },
  streams: [{ index: 0, codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, pix_fmt: 'yuv420p10le' }],
});
eq('视频流无bit_rate用容器码率', noStreamBr[0].MediaSourceInfo.MediaStreams[0].BitRate, 15000000);
const withStreamBr = toEmbyMediaInfo({
  format: { size: '1000', duration: '10', bit_rate: '15000000' },
  streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, bit_rate: '5000000' }],
});
eq('视频流有bit_rate优先', withStreamBr[0].MediaSourceInfo.MediaStreams[0].BitRate, 5000000);

if (fails.length) {
  console.log(`✗ ${fails.length} 个用例失败 / 共 ${pass + fails.length}\n`);
  for (const f of fails) console.log('  ✗ ' + f + '\n');
  process.exit(1);
}
console.log(`✓ 全部通过：${pass} 个用例`);
