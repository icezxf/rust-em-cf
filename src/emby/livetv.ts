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

/** 当前时段节目（CurrentProgram）DTO */
function programDto(p: LiveProgram, ch?: LiveChannel, num = ""): Record<string, unknown> {
  return {
    Id: `epg_${p.channelId}_${p.start}`,
    Name: p.title,
    Type: "Program",
    ChannelId: ch ? channelUuid(ch.id) : p.channelId,
    ChannelName: ch?.name || p.channelId,
    ChannelNumber: num,
    StartDate: iso(p.start),
    EndDate: iso(p.stop),
    Overview: p.desc || "",
    Genres: p.category ? [p.category] : [],
    ServerId: SERVER_ID,
    IsFolder: false,
    MediaType: "Video",
  };
}

/** 频道条目 DTO（标准 BaseItemDto） */
export function channelDto(ch: LiveChannel, num: string, current?: LiveProgram): Record<string, unknown> {
  const imageTags: Record<string, string> = ch.logo ? { Primary: `chlogo_${ch.id}` } : {};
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
    IsFolder: false,
    // 官方 LiveTvChannel.GetMediaSources(): Placeholder MediaSource，IsInfiniteStream=true
    MediaSources: [{
      Id: cid,
      Name: ch.name,
      Protocol: "File",
      Type: "Placeholder",
      IsInfiniteStream: true,
      MediaStreams: [],
      Path: ch.url,
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      SupportsTranscoding: false,
    }],
    MediaSourceCount: 1,
    ImageTags: imageTags,
    // 标准：频道台标 tag（供 /Items/{id}/Images/Primary 取 logo）
    ChannelPrimaryImageTag: ch.logo ? `chlogo_${ch.id}` : undefined,
    // 当前节目（标准 Emby 有此字段，客户端节目单卡片要用）
    CurrentProgram: current ? programDto(current, ch, num) : undefined,
    ServerId: SERVER_ID,
    UserData: { ItemId: cid, Played: false, IsFavorite: false, Key: cid },
  };
}

/** 取当前时段节目（now 在 [start,stop) 内），没有则 undefined */
export function currentProgramOf(programs: LiveProgram[], channelId: string, now = Date.now()): LiveProgram | undefined {
  return programs.find((p) => p.channelId === channelId && p.start <= now && p.stop > now);
}

/** 加载频道 + 节目，构造标准频道 DTO 列表 */
export async function liveChannelItems(env: Env): Promise<Record<string, unknown>[]> {
  const channels = await loadLiveChannels(env);
  const programs = await loadLivePrograms(env);
  const now = Date.now();
  return channels.map((ch, i) => {
    const num = String(i + 1);
    return channelDto(ch, num, currentProgramOf(programs, ch.id, now));
  });
}

/** 标准 LiveTvInfo */
export async function liveTvInfo(env: Env): Promise<Record<string, unknown>> {
  const channels = await loadLiveChannels(env);
  const programs = await loadLivePrograms(env);
  return {
    IsEnabled: channels.length > 0,
    Services: channels.length > 0 ? [{
      Name: "M3U Live TV",
      HomePageUrl: "",
      Status: "Active",
      StatusMessage: `已加载 ${channels.length} 个频道，${programs.length} 个节目`,
      Version: "1.0",
      HasUpdateAvailable: false,
      IsVisible: true,
      Tuners: [],
    }] : [],
    EnabledUsers: [],
  };
}
