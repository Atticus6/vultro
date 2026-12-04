---
title: 文件存储
description: ctx.storage 的上传流程、元数据、下载 URL，以及 R2 / 本地磁盘 / S3 后端。
---

`ctx.storage` 采用 Convex 的两段式上传：先在 mutation 里拿上传地址，上传完成
后再把 `storageId` 写进文档。

## 上传

```ts
export const generateUpload = mutation({
  args: {},
  handler: async (ctx) => {
    return await ctx.storage.generateUploadUrl();
  },
});

export const saveFile = mutation({
  args: { storageId: v.string(), name: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert("files", {
      storageId: args.storageId,
      name: args.name,
    });
  },
});
```

客户端拿到地址后：

```ts
const uploadUrl = await generateUpload({});
const result = await fetch(uploadUrl, {
  method: "POST",
  headers: { "Content-Type": file.type },
  body: file,
});
const { storageId } = await result.json();
```

上传 token 一次性使用并有有效期，避免地址被复用。

## 读取

```ts
const metadata = await ctx.storage.getMetadata(storageId);
const url = await ctx.storage.getUrl(storageId);
const bytes = await ctx.storage.get(storageId);
await ctx.storage.delete(storageId);
```

- `getMetadata` 返回 `size`、`sha256`、`contentType` 等；
- `getUrl` 在文件不存在时返回 `null`；
- `get` 返回 `Uint8Array`；
- 删除会同时清理元数据与内容后端。

## 内容后端

元数据始终在 SQLite / D1；字节可以放在不同后端：

| 运行时     | 默认                         | 可选                                       |
| ---------- | ---------------------------- | ------------------------------------------ |
| Cloudflare | R2（未绑定则 SQLite base64） | `@vultro/storage-r2`                       |
| Bun        | `<dataDir>/blobs`            | `"none"`、自定义目录、`@vultro/storage-s3` |
| Node       | `<dataDir>/blobs`            | `"none"`、自定义目录、`@vultro/storage-s3` |

每种后端都是独立包，在 `vultro.config.ts` 里按需 import：

```ts
import { defineConfig } from "@vultro/core/config";
import { r2Storage } from "@vultro/storage-r2";
// import { s3Storage } from "@vultro/storage-s3";
// import { localStorage } from "@vultro/storage-local";

export default defineConfig({
  cloudflare: {
    storage: r2Storage(),
    worker: { name: "my-app", compatibilityDate: "2026-11-23" },
  },
});
```

不配置 `storage` 时使用运行时默认值，应用代码不需要区分平台。

Bun / Node 的本地布局：

```text
.vultro/
  data.sqlite
  blobs/
    objects/<storageId>
    objects/<storageId>.meta.json
```

备份一个数据目录即可同时备份文档和文件。

## S3

```ts
import { createS3BlobStore } from "@vultro/storage-s3";

await createBunRuntime({
  modules,
  dataDir: ".vultro",
  blobs: createS3BlobStore({
    bucket: "my-bucket",
    region: "us-east-1",
    prefix: "my-app",
  }),
});
```

凭据从 `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` 读取，不写进配置文件。
适配器直接使用 `Bun.S3Client`，不引入 AWS SDK；Node 使用同一实现。

## 快照

Deployment 快照会包含 app 与组件的文件元数据和内容。恢复时走
`storage.replaceAll()`，不会留下旧文件与新文件混在一起的半状态。
