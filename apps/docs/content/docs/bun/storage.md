---
title: 文件存储
description: Bun 运行时的本地磁盘、SQLite base64、自定义目录与 S3 BlobStore。
---

Bun 的文件存储分两层：

- **元数据**（id / size / sha256 / contentType）在 SQLite；
- **字节**交给 `BlobStore` 适配器。

元数据必须同步可读，因为 `getMetadata` / `list` 是同步方法；字节体积大，适合放
对象存储或磁盘。

## 默认：本地磁盘

```ts
await createBunRuntime({
  modules,
  dataDir: ".vultro",
});
```

布局：

```text
.vultro/
  data.sqlite
  blobs/
    objects/<storageId>
    objects/<storageId>.meta.json
```

备份数据目录即可同时备份文档和文件。

## 关闭外部后端

```ts
await createBunRuntime({
  modules,
  dataDir: ".vultro",
  blobs: "none",
});
```

字节只存 SQLite 的 base64 副本，适合文件很小、想少一个目录的场景。与 Cloudflare
无 R2 时的行为一致。

## 自定义目录

```ts
import { createLocalBlobStore } from "@vultro/storage-local";

await createBunRuntime({
  modules,
  dataDir: ".vultro",
  blobs: createLocalBlobStore({ root: "/data/blobs" }),
});
```

## S3 / MinIO

```ts
import { createS3BlobStore } from "@vultro/storage-s3";

await createBunRuntime({
  modules,
  dataDir: ".vultro",
  blobs: createS3BlobStore({
    bucket: "my-bucket",
    region: "us-east-1",
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
    endpoint: process.env.S3_ENDPOINT,
    prefix: "my-app",
  }),
});
```

Bun 版直接使用内置的 `Bun.S3Client`，不引入 AWS SDK：

- SigV4 签名、重试、分片、并发由 Bun 负责；
- 支持 AWS S3 以及 MinIO / R2 的 S3 网关；
- 适配器只负责加前缀与形状转换。

## 对象 key

逻辑 key 是 `<namespace>/objects/<storageId>`，**不含前缀**；前缀由各适配器自己
的 `prefix` / `root` 配置决定。这样同一份元数据可以在不同后端之间迁移，只要前缀
配置对齐即可。

## 切换后端

元数据始终留在 SQLite，所以切换后端不会影响已登记的文件列表；但**旧文件不会自动
迁移**。换后端后旧文件可能读不到（会回退到 SQLite 副本，如果之前没开双写则返回
404）。生产环境切换前应先迁移对象。
