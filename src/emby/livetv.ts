/** LiveTV DTO —— 严格对照真实标准 Emby 4.8.10.0 基准（/tmp/emby_std/*.json）。
 *  关键点：标准 Emby 频道列表是极简 9 字段，Id 是纯数字字符串；PlaybackInfo
 *  直接给真实 m3u8 URL（Protocol=Http, Type=Default, SupportsTranscoding=true），
 *  不是 Jellyfin OpenAPI 那套 Placeholder/ChannelId/CurrentProgram 字段。 */
import type { Env } from "../infra/types";
import { SERVER_ID } from "../infra/util";
import { uuidOf } from "../infra/crypto";
import { loadLiveChannels, loadLivePrograms, type LiveChannel, type LiveProgram } from "../api/web/livetv";

const iso = (t: number) => new Date(t).toISOString();
const hex32 = (s: string) => uuidOf("livetv", s).replace(/-/g, "");
export { hex32 };

/** 直播TV view 固定数字 id（标准基准就是 "630"）与 32hex guid */
export const LIVETV_VIEW_ID = "630";
export const LIVETV_VIEW_GUID = hex32("livetv-view");
/** 分组→稳定数字tag id（标准Emby的tag id是数字，如1379）。用hex前4位转整数，稳定且唯一。 */
export function groupTagId(group: string): string {
  return String(parseInt(hex32(`group_${group}`).slice(0, 8), 16) % 900000 + 100000);
}
/** tag id→分组名 */
export function groupByTagId(channels: LiveChannel[], tagId: string): string | null {
  for (const c of channels) {
    if (c.group && c.group !== '未分类' && groupTagId(c.group) === tagId) return c.group;
  }
  return null;
}

/** 频道对外数字 id（标准 Emby: Id 纯数字字符串，如 "1570"）。
 *  用 900000+序号，避开普通电影 id（当前 5 位数）。序号来自内部 id 的 txt_N/ch_N。 */
export function channelPublicId(ch: LiveChannel, index: number): string {
  const m = String(ch.id || "").match(/^(?:txt|ch)_(\d+)$/i);
  const n = m ? Number(m[1]) : index + 1;
  return String(900000 + n);
}
/** 数字 id → 频道（反查） */
export function channelByPublicId(channels: LiveChannel[], publicId: string): { ch: LiveChannel; index: number } | null {
  for (let i = 0; i < channels.length; i++) {
    if (channelPublicId(channels[i], i) === publicId) return { ch: channels[i], index: i };
  }
  return null;
}
/** 台标 tag（32hex，标准 ImageTags.Primary 就是 32hex） */
export function logoTag(ch: LiveChannel): string { return hex32(`logo_${ch.id}`); }

/** 节目 DTO —— 仅 /LiveTv/Programs 用（保持原有，标准频道列表里没有 CurrentProgram） */
export function programDto(p: LiveProgram, ch?: LiveChannel, num = "", idx = 0): Record<string, unknown> {
  return {
    Id: `epg_${p.channelId}_${p.start}_${idx}`,
    Name: p.title,
    Type: "Program",
    ChannelId: ch ? channelPublicId(ch, 0) : p.channelId,
    ChannelName: ch?.name || p.channelId,
    ChannelNumber: num,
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

/** 标准频道列表项（严格 9 字段，照抄 /tmp/emby_std/channels.json） */
export function channelDto(ch: LiveChannel, index: number, isFavorite = false): Record<string, unknown> {
  return {
    Name: ch.name,
    ServerId: SERVER_ID,
    Id: channelPublicId(ch, index),
    IsFolder: false,
    Type: "TvChannel",
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: isFavorite, Played: false },
    ImageTags: { Primary: logoTag(ch) },
    BackdropImageTags: [],
    MediaType: "Video",
    // 非标准扩展（Hills 等客户端用来分组；严格标准客户端会忽略多余字段）：
    // 把 M3U/TXT 的 group-title/#genre# 分组作为 Tags+Genres 传出去。
    ...(ch.group && ch.group !== '未分类' ? { Genres: [groupTagId(ch.group)], Tags: [groupTagId(ch.group)] } : {}),
  };
}

/** 标准频道详情（照抄 /tmp/emby_std/channel_detail.json） */
export function channelDetailDto(ch: LiveChannel, index: number, isFavorite = false): Record<string, unknown> {
  const id = channelPublicId(ch, index);
  return {
    // UserData：客户端详情页收藏按钮依赖它（列表有UserData但详情页没有会导致按钮消失）
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: isFavorite, Played: false, Key: id, ItemId: id },
    Name: ch.name, ServerId: SERVER_ID, Id: id,
    Etag: hex32(`etag_${ch.id}`),
    DateCreated: "2026-01-01T00:00:00.0000000Z",
    CanDelete: false, CanDownload: false,
    PresentationUniqueKey: hex32(`present_${ch.id}`),
    SortName: ch.name, ForcedSortName: ch.name,
    ExternalUrls: [], Taglines: [], RemoteTrailers: [], ProviderIds: {},
    IsFolder: false, ParentId: LIVETV_VIEW_ID, Type: "TvChannel",
    DisplayPreferencesId: hex32(`disp_${ch.id}`),
    ImageTags: { Primary: logoTag(ch) },
    BackdropImageTags: [], MediaType: "Video",
    PrimaryImageAspectRatio: 1.7777777777777777,  // 标准频道详情有此字段（16:9台标）
    LockedFields: [], LockData: false,
    // 标准 /Users/{id}/Items/{channelId} 详情特有字段（Yamby 靠 MediaSources 渲染详情页）：
    // 注意这是 Placeholder（Protocol=File），和 PlaybackInfo 的可播放 MediaSource 不同。
    Path: null,
    MediaStreams: [],
    MediaSources: [{
      AddApiKeyToDirectStreamUrl: false, Formats: [], HasMixedProtocols: false,
      Id: hex32(`present_${ch.id}`), IsInfiniteStream: true, IsRemote: false,
      ItemId: id, MediaStreams: [], Name: ch.name, Protocol: "File",
      ReadAtNativeFramerate: false, RequiredHttpHeaders: {},
      RequiresClosing: false, RequiresLooping: false, RequiresOpening: false,
      SupportsDirectPlay: true, SupportsDirectStream: true, SupportsProbing: false,
      SupportsTranscoding: true, Type: "Placeholder",
    }],
    TagItems: ch.group && ch.group !== '未分类' ? [{ Name: ch.group, Id: Number(groupTagId(ch.group)) }] : [],
  };
}

/** 标准 MediaSource 主体（PlaybackInfo 和 LiveStreams/Open 共用） */
function channelMediaSource(ch: LiveChannel, index: number, useProxy = false): Record<string, unknown> {
  return {
      Protocol: "Http",
      Id: hex32(`ms_${ch.id}`),
      Path: useProxy ? `/emby/LiveTv/Channels/${channelPublicId(ch, index)}/proxy.m3u8` : ch.url,
      Type: "Default",
      IsRemote: true,
      HasMixedProtocols: false,
      SupportsTranscoding: true,
      SupportsDirectStream: false,
      SupportsDirectPlay: false,
      IsInfiniteStream: true,
      RequiresOpening: true,
      OpenToken: `${hex32("token")}_${channelPublicId(ch, index)}_${hex32(`ms_${ch.id}`)}`,
      RequiresClosing: true,
      RequiresLooping: true,
      SupportsProbing: false,
      MediaStreams: [
        { VideoRange: "SDR", DisplayTitle: "", IsInterlaced: false, IsDefault: false, IsForced: false,
          IsHearingImpaired: false, Type: "Video", Index: -1, IsExternal: false, IsTextSubtitleStream: false,
          SupportsExternalStream: false, Protocol: "File", ExtendedVideoType: "None",
          ExtendedVideoSubType: "None", ExtendedVideoSubTypeDescription: "None" },
        { DisplayTitle: "", IsInterlaced: false, IsDefault: false, IsForced: false, IsHearingImpaired: false,
          Type: "Audio", Index: -1, IsExternal: false, IsTextSubtitleStream: false,
          SupportsExternalStream: false, Protocol: "File", ExtendedVideoType: "None",
          ExtendedVideoSubType: "None", ExtendedVideoSubTypeDescription: "None" },
      ],
      Formats: [],
      RequiredHttpHeaders: { "User-Agent": "Mozilla/5.0", Referer: "", Referrer: "" },
      AddApiKeyToDirectStreamUrl: false,
      ReadAtNativeFramerate: false,
      DefaultAudioStreamIndex: -1,
    };
}
/** 标准 PlaybackInfo（照抄 /tmp/emby_std/playbackinfo.json） */
export function channelPlaybackInfo(ch: LiveChannel, index: number, useProxy = false) {
  return {
    MediaSources: [channelMediaSource(ch, index, useProxy)],
    PlaySessionId: uuidOf("play-session", `${ch.id}_${Date.now()}`),
  };
}
/** LiveStreams/Open 返回：MediaSource + LiveStreamId + Bitrate（照抄标准 Open 响应） */
export function channelLiveStreamSource(ch: LiveChannel, index: number): Record<string, unknown> {
  const ms = channelMediaSource(ch, index);
  const { OpenToken: _drop, ...rest } = ms;  // 标准 Open 响应不含 OpenToken，改用 LiveStreamId
  return {
    ...rest,
    LiveStreamId: `${hex32("livestream")}_${hex32("open")}_${hex32(`ms_${ch.id}`)}`,
    Bitrate: 10000000,
  };
}

/** 取当前时段节目（now 在 [start,stop) 内），没有则 undefined。
 *  ids 可传多个候选（内部 id + 频道名），规范化：去横杠、去空格、小写。 */
/** EPG频道名归一化：去横杠/空格/大小写，提升 CCTV1↔CCTV-1↔cctv 1 匹配率 */
export function normChId(v: string): string {
  return String(v || '').toLowerCase().replace(/[-\s·]/g, '');
}
export function currentProgramOf(programs: LiveProgram[], channelIds: string | string[], now = Date.now()): LiveProgram | undefined {
  const ids = new Set((Array.isArray(channelIds) ? channelIds : [channelIds]).map(normChId).filter(Boolean));
  return programs.find((p) => ids.has(normChId(p.channelId)) && p.start <= now && p.stop > now);
}

/** 加载频道，构造标准频道列表（极简 9 字段） */
export async function liveChannelItems(env: Env, userId = 0): Promise<Record<string, unknown>[]> {
  const channels = await loadLiveChannels(env);
  const favIds = new Set<string>();
  if (userId && channels.length) {
    try {
      const rows = await env.DB.prepare("SELECT item_id FROM user_data WHERE user_id=?1 AND is_favorite=1").bind(userId).all<{ item_id: string }>();
      for (const r of rows.results) favIds.add(r.item_id);
    } catch { /* ignore */ }
  }
  return channels.map((ch, i) => channelDto(ch, i, favIds.has(channelPublicId(ch, i))));
}

/** 标准 LiveTvInfo —— 严格照抄基准：只有 IsEnabled + EnabledUsers（无 Services） */
export async function liveTvInfo(env: Env): Promise<Record<string, unknown>> {
  const channels = await loadLiveChannels(env);
  let enabledUsers: string[] = [];
  try {
    const rows = await env.DB.prepare("SELECT id FROM users WHERE enable_live_tv = 1 OR enable_live_tv IS NULL").all<{ id: number }>();
    enabledUsers = rows.results.map((r) => String(r.id));
  } catch { /* ignore */ }
  return { IsEnabled: channels.length > 0, EnabledUsers: enabledUsers };
}
