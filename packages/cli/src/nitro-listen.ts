/** 保留独立产物的监听默认值，由 Nitro preset 实际打开端口和处理退出。 */
const rawPort =
  process.env.VULTRO_PORT || process.env.NITRO_PORT || process.env.PORT || "3100";
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`Invalid port: ${rawPort}`);
}
// Nitro 优先从 NITRO_* 读取监听参数。显式 VULTRO_* 应继续覆盖通用环境变量。
if (process.env.VULTRO_HOST) process.env.NITRO_HOST = process.env.VULTRO_HOST;
if (process.env.VULTRO_PORT) process.env.NITRO_PORT = String(port);

export default { hostname: "127.0.0.1", port };
