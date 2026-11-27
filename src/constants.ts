//! 固定配置：openlist 地址由仓库 config/openlist.yml 管理（同步在 GitHub 完成）。
//! Worker 侧仅用它把 /d/ 播放链接解析成签名直链做缓存，不做目录管理。

export const OPENLIST_URL = "https://ali.icefire000.eu.org";
// 播放直链解析只需要 openlist 地址（/api/fs/get 用 fire 账号的 token 动态换取）。
// 这里不写死 token：首次播放时用下面的账号登录一次，缓存在模块内。
export const OPENLIST_USER = "fire";
export const OPENLIST_PASS = "boc81838";
