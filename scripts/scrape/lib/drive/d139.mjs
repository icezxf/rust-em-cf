/**
 * 139（移动云盘）驱动：只支持列目录。
 *
 * 移动/重命名/上传需要 139 个人云的内部接口，我们目前没有可靠实现
 * （QMS 也不支持 139），所以这里明确声明不支持，由上层跳过并提示，
 * 而不是假装能用然后半路失败。
 */
export async function make139Driver({ logger = console } = {}) {
  const unsupported = (what) => {
    throw new Error(`139 驱动暂不支持${what}（缺接口实现），请换 115 或 OpenList`);
  };
  return {
    kind: '139',
    capabilities: { list: true, move: false, rename: false, mkdir: false, upload: false },
    async resolveDir(path) { return String(path || '/'); },
    async listDir(_handle) { unsupported('列目录之外的自动化'); },
    async move() { unsupported('移动'); },
    async rename() { unsupported('重命名'); },
    async mkdir() { unsupported('建目录'); },
    async upload() { unsupported('上传'); },
    async close() {},
  };
}
