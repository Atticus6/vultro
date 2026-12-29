/** 将 R2 bucket 适配为 Core 的 KeyValueStore（文件字节与元信息都存 R2）。 */
import type { R2Bucket, R2ObjectBody } from "@cloudflare/workers-types";
import type { KeyValueStore } from "../index.ts";

/** customMetadata 里记录对象类型：json 或 raw。 */
const KIND_KEY = "kind";

/** 读取 R2 对象字节并规范成 Uint8Array。 */
function bytesOf(object: R2ObjectBody): Promise<Uint8Array> {
  return object.arrayBuffer().then((buffer) => new Uint8Array(buffer));
}

/** 基于 R2 bucket 的 KeyValueStore 实现。 */
export class R2KeyValueStore implements KeyValueStore {
  private readonly bucket: R2Bucket;

  constructor(
    bucket: R2Bucket,
    private readonly prefix = "",
  ) {
    this.bucket = bucket;
  }

  async getItem(key: string): Promise<unknown> {
    const object = await this.bucket.get(this.prefix + key);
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
    await this.bucket.put(this.prefix + key, JSON.stringify(value ?? null), {
      customMetadata: { [KIND_KEY]: "json" },
      httpMetadata: { contentType: "application/json" },
    });
  }

  async removeItem(key: string): Promise<void> {
    await this.bucket.delete(this.prefix + key);
  }

  async getItemRaw(key: string): Promise<Uint8Array | string | null> {
    const object = await this.bucket.get(this.prefix + key);
    if (!object) return null;
    if (object.customMetadata?.[KIND_KEY] === "json") {
      return object.text();
    }
    return bytesOf(object);
  }

  async setItemRaw(key: string, value: Uint8Array): Promise<void> {
    await this.bucket.put(this.prefix + key, value, {
      customMetadata: { [KIND_KEY]: "raw" },
      httpMetadata: { contentType: "application/octet-stream" },
    });
  }

  /** 分页删除当前实例的存储键。旧单例只占用 storage/，不能清空整个 bucket。 */
  async clearInstance(): Promise<void> {
    const prefix = this.prefix || "storage/";
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, limit: 1000, cursor });
      if (page.objects.length > 0) {
        await this.bucket.delete(page.objects.map((object) => object.key));
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }

  async getItems(keys: string[]): Promise<unknown[]> {
    return Promise.all(keys.map((key) => this.getItem(key)));
  }

  async getKeys(base = ""): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.bucket.list({
        prefix: this.prefix + base,
        ...(cursor ? { cursor } : {}),
      });
      for (const object of page.objects)
        keys.push(object.key.slice(this.prefix.length));
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    return keys;
  }
}
