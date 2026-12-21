/** 将 R2 bucket 适配为 Core 的 KeyValueStore（文件字节与元信息都存 R2）。 */
import type { KeyValueStore } from "@vultro/core";
import type { R2BucketLike, R2ObjectLike } from "./types.ts";

/** customMetadata 里记录对象类型：json 或 raw。 */
const KIND_KEY = "kind";

/** 读取 R2 对象字节并规范成 Uint8Array。 */
function bytesOf(object: R2ObjectLike): Promise<Uint8Array> {
  return object.arrayBuffer().then((buffer) => new Uint8Array(buffer));
}

/** 基于 R2 bucket 的 KeyValueStore 实现。 */
export class R2KeyValueStore implements KeyValueStore {
  private readonly bucket: R2BucketLike;

  constructor(bucket: R2BucketLike) {
    this.bucket = bucket;
  }

  async getItem(key: string): Promise<unknown> {
    const object = await this.bucket.get(key);
    if (!object) return null;
    if (object.customMetadata?.[KIND_KEY] === "raw") {
      return bytesOf(object);
    }
    const text = await object.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  async setItem(key: string, value: unknown): Promise<void> {
    if (value instanceof Uint8Array) {
      await this.setItemRaw(key, value);
      return;
    }
    if (value instanceof ArrayBuffer) {
      await this.setItemRaw(key, new Uint8Array(value));
      return;
    }
    await this.bucket.put(key, JSON.stringify(value ?? null), {
      customMetadata: { [KIND_KEY]: "json" },
      httpMetadata: { contentType: "application/json" },
    });
  }

  async removeItem(key: string): Promise<void> {
    await this.bucket.delete(key);
  }

  async getItemRaw(key: string): Promise<Uint8Array | string | null> {
    const object = await this.bucket.get(key);
    if (!object) return null;
    if (object.customMetadata?.[KIND_KEY] === "json") {
      return object.text();
    }
    return bytesOf(object);
  }

  async setItemRaw(key: string, value: Uint8Array): Promise<void> {
    await this.bucket.put(key, value, {
      customMetadata: { [KIND_KEY]: "raw" },
      httpMetadata: { contentType: "application/octet-stream" },
    });
  }

  async getItems(keys: string[]): Promise<unknown[]> {
    return Promise.all(keys.map((key) => this.getItem(key)));
  }

  async getKeys(base = ""): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.bucket.list({
        ...(base ? { prefix: base } : {}),
        ...(cursor ? { cursor } : {}),
      });
      for (const object of page.objects) keys.push(object.key);
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    return keys;
  }
}
