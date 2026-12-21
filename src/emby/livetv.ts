/** LiveTV DTO —— 按标准 Emby BaseItemDto 构造频道/节目。
 *  标准 /LiveTv/Channels 返回 BaseItemDtoQueryResult；频道条目是 Type='Channel' 的 BaseItemDto，
 *  关键字段：ChannelId/ChannelNumber/ChannelName/CurrentProgram/ChannelPrimaryImageTag。 */
import type { Env } from "../infra/types";
import { SERVER_ID } from "../infra/util";
import { uuidOf } from "../infra/crypto";
import { loadLiveChannels, loadLivePrograms, type LiveChannel, type LiveProgram } from "../api/web/livetv";

const iso = (t: number) => new Date(t).toISOString();
/** 频道内部id(ch_1) → 标准UUID */
export function channelUuid(internalId: string): string { return uuidOf("channel", internalId); }
/** 直播TV view 的标准 UUID（官方是 named view GUID，这里用确定性 UUID）*/
export const LIVETV_VIEW_ID = uuidOf("livetv-view", "root");

/** 节目 DTO（对齐官方 AddInfoToProgramDto + BaseItemDto） */
export function programDto(p: LiveProgram, ch?: LiveChannel, num = "", idx = 0): Record<string, unknown> {
  return {
    Id: `epg_${p.channelId}_${p.start}_${idx}`,
    Name: p.title,
    Type: "Program",  // 官方 LiveTvProgram.GetClientTypeName()="Program"
    ChannelId: ch ? channelUuid(ch.id) : p.channelId,
    ChannelName: ch?.name || p.channelId,
    ChannelNumber: num,
    ChannelPrimaryImageTag: ch?.logo ? `chlogo_${ch.id}` : undefined,
    StartDate: iso(p.start),
    EndDate: iso(p.stop),
    Overview: p.desc || "",
    Genres: p.category ? [p.category] : [],
    MediaType: "Video",
    IsMovie: false, IsSeries: false, IsSports: false, IsNews: false, IsKids: false, IsLive: true,
    ServerId: SERVER_ID,
    IsFolder: false,
  };
}

/** 频道条目 DTO（标准 BaseItemDto） */
export function channelDto(ch: LiveChannel, num: string, current?: LiveProgram, isFavorite = false, userId = 0): Record<string, unknown> {
  // 台标：源有 logo 用源，无 logo 也按频道名自动生成（images.ts 会构造台标库 URL）
  const imageTags: Record<string, string> = { Primary: `chlogo_${ch.id}` };
  // 标准 BaseItemDto.Id 是 uuid；内部 ch_1 映射到确定性 UUID（播放路由按 UUID 反查）
  const cid = channelUuid(ch.id);
  return {
    Id: cid,
    Name: ch.name,
    Type: "TvChannel",  // 官方 Emby/Jellyfin 源码: LiveTvChannel.GetClientTypeName()="TvChannel"
    ChannelId: cid,
    ChannelName: ch.name,
    ChannelNumber: num,
    // 标准 AddChannelInfo: dto.Number = channel.Number（数字），dto.ChannelNumber = channel.Number（字符串）
    Number: Number(num) || 0,
    ChannelType: "TV",  // 标准枚举 TV/Radio；group 是分组名，不是 ChannelType
    MediaType: "Video",
    LocationType: "Remote",  // 官方 LiveTvChannel.LocationType = Remote
    PlayAccess: "Full",  // 标准 PlayAccess 枚举 Full/None
    EnableMediaSourceDisplay: true,  // 标准：频道允许显示媒体源
    // 官方 LiveTvChannel.CreateSortName(): "00001.0-CCTV-1"（按频道号排序）
    SortName: `${num.padStart(5, "0")}.0-${ch.name}`,
    Etag: `ch_${ch.id}_${ch.logo || ""}`,  // 稳定 Etag（标准 GetEtag 的简化）
    IsFolder: false,
    // 官方 LiveTvChannel.GetMediaSources(): Placeholder MediaSource，IsInfiniteStream=true
    // 严格对齐官方 LiveTvChannel.GetMediaSources()：只设这 7 个字段。
    // 注意：Placeholder 不设 SupportsDirectPlay/Stream，否则客户端会直接播 Path 绕过 302。
    MediaSources: [{
      Id: cid,
      Name: ch.name,
      Protocol: "File",
      Type: "Placeholder",
      IsInfiniteStream: true,
      MediaStreams: [],
      Path: ch.url,
      RunTimeTicks: null,
    }],
    MediaSourceCount: 1,
    ImageTags: imageTags,
    // 标准 BaseItemDto：类型=Genres、标签=Tags 两个独立字段。
    // 把 M3U/TXT 分组（央视/卫视/地方…）同时写进两者，兼容「按类型」和「按标签」两种筛选。
    Genres: ch.group ? [ch.group] : [],
    Tags: ch.group ? [ch.group] : [],
    // 标准：频道台标 tag（供 /Items/{id}/Images/Primary 取 logo）
    ChannelPrimaryImageTag: `chlogo_${ch.id}`,
    // 当前节目（标准 Emby 有此字段，客户端节目单卡片要用）
    CurrentProgram: current ? programDto(current, ch, num) : undefined,
    ServerId: SERVER_ID,
    // 标准 UserItemDataDto 完整字段：客户端收藏按钮/喜欢/进度依赖这些字段存在
    UserData: {
      ItemId: cid, Key: cid, Played: false, IsFavorite: isFavorite,
      PlaybackPositionTicks: 0, PlayCount: 0, Likes: false,
      LastPlayedDate: null, PlayedPercentage: 0, Rating: null, UnplayedItemCount: 0,
    },
  };
}

/** 取当前时段节目（now 在 [start,stop) 内），没有则 undefined。
 *  ids 可传多个候选（内部 id + 频道名），因为 EPG 的 channel id 常是频道名（CCTV1），
 *  而 M3U/TXT 频道的内部 id 可能是 txt_N/ch_N。规范化：去横杠、去空格、小写。 */
const normChId = (v: string) => String(v || '').toLowerCase().replace(/[-\s]/g, '');
export function currentProgramOf(programs: LiveProgram[], channelIds: string | string[], now = Date.now()): LiveProgram | undefined {
  const ids = new Set((Array.isArray(channelIds) ? channelIds : [channelIds]).map(normChId).filter(Boolean));
  return programs.find((p) => ids.has(normChId(p.channelId)) && p.start <= now && p.stop > now);
}

/** 加载频道 + 节目，构造标准频道 DTO 列表 */
export async function liveChannelItems(env: Env, userId = 0): Promise<Record<string, unknown>[]> {
  const channels = await loadLiveChannels(env);
  const programs = await loadLivePrograms(env);
  const now = Date.now();
  // 收藏状态：与普通 item 共用 user_data.is_favorite（item_id = 频道 UUID）
  const favIds = new Set<string>();
  if (userId && channels.length) {
    try {
      const rows = await env.DB.prepare("SELECT item_id FROM user_data WHERE user_id=?1 AND is_favorite=1").bind(userId).all<{ item_id: string }>();
      for (const r of rows.results) favIds.add(r.item_id);
    } catch { /* ignore */ }
  }
  return channels.map((ch, i) => {
    const num = String(i + 1);
    const cid = channelUuid(ch.id);
    return channelDto(ch, num, currentProgramOf(programs, [ch.id, ch.name], now), favIds.has(cid), userId);
  });
}

/** 标准 LiveTvInfo */
export async function liveTvInfo(env: Env): Promise<Record<string, unknown>> {
  const channels = await loadLiveChannels(env);
  const programs = await loadLivePrograms(env);
  // 标准：EnabledUsers 列出有 EnableLiveTvAccess 权限的用户。本项目默认所有用户都有直播权限。
  let enabledUsers: string[] = [];
  try {
    const rows = await env.DB.prepare("SELECT id FROM users WHERE enable_live_tv = 1 OR enable_live_tv IS NULL").all<{ id: number }>();
    enabledUsers = rows.results.map((r) => String(r.id));
  } catch { /* ignore */ }
  return {
    IsEnabled: channels.length > 0,
    Services: channels.length > 0 ? [{
      Name: "M3U Live TV",
      HomePageUrl: "",
      Status: "Ok",  // 标准枚举: Ok/Unavailable
      StatusMessage: `已加载 ${channels.length} 个频道，${programs.length} 个节目`,
      Version: "1.0",
      HasUpdateAvailable: false,
      IsVisible: true,
      // 标准 LiveTvServiceInfo.Tuners：tuner 名字列表（官方 IsLiveTvEnabled 要求 tuner 存在）
      Tuners: ["M3U"],
    }] : [],
    EnabledUsers: enabledUsers,
  };
}
