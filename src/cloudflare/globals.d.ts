/** Cloudflare Durable Object 运行时用到的最小全局类型。 */
interface VultroDurableSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: string,
    listener: (event: { data?: unknown }) => void,
  ): void;
}

declare class WebSocketPair {
  0: VultroDurableSocket;
  1: VultroDurableSocket;
}

interface ResponseInit {
  webSocket?: VultroDurableSocket;
}
