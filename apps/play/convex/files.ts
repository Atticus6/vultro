import { ConvexError, v } from "convex/values";
// 用官方 validator 而不是手写 `v.object({ cursor, numItems })`：
// `usePaginatedQuery` 会额外注入 `id` / `endCursor` 等字段，手写的严格
// 对象校验会把它们判为 unexpected field（已实测复现）。
import { paginationOptsValidator } from "convex/server";
import { mutation, query } from "./_generated/server";

/**
 * 文件管理示例：`ctx.storage` 的增删改查。
 *
 * 这是 Convex 文件存储的典型用法，整个流程分三步：
 *
 * 1. `generateUploadUrl()`（mutation）——拿到一次性上传地址；
 * 2. `fetch(url, { method: "POST", body: file })`——上传字节，拿到 `storageId`；
 * 3. `saveFile()`（mutation）——把 `storageId` 连同展示用的元数据写进 `files` 表。
 *
 * 为什么要单独一张 `files` 表：`ctx.storage` 只负责字节和
 * `contentType` / `size` / `sha256` 这类系统元数据，不存业务字段（标题、
 * 描述、上传者）。Convex 官方也是这个模式——用一张普通表引用 `storageId`。
 *
 * 「改」在这里是**替换内容**：`replaceFile` 先写入新文件、再改文档指向新的
 * `storageId`、最后删掉旧文件。顺序不能反——先删旧文件的话，中间失败会让
 * 文档指向一个不存在的 ID。
 */

/** 文件标题的最大长度；和 todo 的 500 保持一致，避免两处限制不一致。 */
const MAX_TITLE_LENGTH = 200;

/** 文件描述的最大长度。 */
const MAX_DESCRIPTION_LENGTH = 2000;

/**
 * 分页列出文件，最新的在最前面。
 *
 * 为什么用游标分页而不是 `take(200)`：固定截断会让第 201 个之后的文件
 * 彻底不可达——列表里看不到，也就没法下载 / 编辑 / 删除。
 *
 * `paginationOpts` 的形状与 Convex 官方一致（`{ cursor, numItems }`），
 * 返回 `{ page, isDone, continueCursor }`，前端可以直接复用同一套写法。
 */
export const paginated = query({
  args: {
    // 官方 validator：形状与 `usePaginatedQuery` 的注入字段完全对齐。
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const numItems = Math.min(Math.max(args.paginationOpts.numItems, 1), 200);
    const cursor = args.paginationOpts.cursor ?? "";
    // 用 `by_createdAt` 索引分页；游标就是上一页最后一条的 `createdAt`。
    // 同一毫秒内可能有多个文件，所以再按 `_id` 兜底排序保证稳定。
    const result = await ctx.db
      .query("files")
      .withIndex("by_createdAt")
      .order("desc")
      .paginate({ cursor: cursor || null, numItems });

    const page = await Promise.all(
      result.page.map(async (file) => ({
        ...file,
        // `getUrl()` 在 query 里允许（只读元数据，不读字节）；文件被并发
        // 删除时返回 null，前端据此显示「已失效」而不是报错。
        url: await ctx.storage.getUrl(file.storageId),
      })),
    );
    return { page, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

/**
 * 列出最新的 200 个文件（不分页）。
 *
 * 保留它是为了兼容既有调用（测试、脚本、dashboard）；页面请用
 * `paginated`，否则第 200 个之后的文件不可达。
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const files = await ctx.db.query("files").order("desc").take(200);
    return Promise.all(
      files.map(async (file) => ({
        ...file,
        url: await ctx.storage.getUrl(file.storageId),
      })),
    );
  },
});

/** 读取单个文件的元数据 + 下载地址；不存在返回 null。 */
export const get = query({
  args: { id: v.id("files") },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.id);
    if (!file) return null;
    return { ...file, url: await ctx.storage.getUrl(file.storageId) };
  },
});

/**
 * 生成一次性上传地址。
 *
 * 客户端拿到后直接 `fetch(url, { method: "POST", body: file })`，响应里
 * 是 `{ storageId }`。token 一次性使用且 1 小时后过期（见 core 的 storage.ts）。
 */
export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => ctx.storage.generateUploadUrl(),
});

/**
 * 检查 `storageId` 是否已经被另一条 `files` 记录引用。
 *
 * 为什么必须检查：`ctx.storage` 的字节没有引用计数，两条记录共用同一个
 * `storageId` 时，删掉其中任意一条都会把字节删掉，另一条立刻变成
 * 「元数据还在、内容读不到」的坏数据（已实测复现）。
 *
 * 用 `by_storageId` 索引查，避免全表扫描。`excludeId` 用于 `replaceFile`
 * 排除记录自己。
 */
async function assertStorageIdUnused(
  ctx: { db: { query: (table: "files") => any } },
  storageId: string,
  excludeId?: string,
): Promise<void> {
  const existing = await ctx.db
    .query("files")
    .withIndex("by_storageId", (q: any) => q.eq("storageId", storageId))
    .first();
  if (existing && existing._id !== excludeId) {
    throw new ConvexError({
      code: "STORAGE_ALREADY_LINKED",
      message: "这个文件内容已经属于另一条记录，请重新上传",
    });
  }
}

/**
 * 把已上传的文件登记到 `files` 表。
 *
 * 只接受已经存在的 `storageId`——避免前端传一个不存在的 ID 造成悬空引用。
 * `size` / `contentType` 从存储层读，不信任客户端上报的值。
 */
export const saveFile = mutation({
  args: {
    storageId: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const title = args.title.trim();
    if (title.length === 0) {
      throw new ConvexError({ code: "EMPTY_TITLE", message: "文件名不能为空" });
    }
    if (title.length > MAX_TITLE_LENGTH) {
      throw new ConvexError({
        code: "TITLE_TOO_LONG",
        message: `文件名最多 ${MAX_TITLE_LENGTH} 个字符`,
      });
    }
    const description = args.description?.trim() ?? "";
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new ConvexError({
        code: "DESCRIPTION_TOO_LONG",
        message: `描述最多 ${MAX_DESCRIPTION_LENGTH} 个字符`,
      });
    }

    const metadata = await ctx.storage.getMetadata(args.storageId);
    if (!metadata) {
      throw new ConvexError({
        code: "STORAGE_NOT_FOUND",
        message: "文件内容不存在，请重新上传",
      });
    }
    // 同一个 storageId 不能登记两次，否则删除其中一条会破坏另一条。
    await assertStorageIdUnused(ctx, args.storageId);

    return ctx.db.insert("files", {
      storageId: args.storageId,
      title,
      ...(description ? { description } : {}),
      size: metadata.size,
      ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
      createdAt: Date.now(),
    });
  },
});

/**
 * 修改文件信息（标题 / 描述）。
 *
 * 只改 `files` 表里的业务字段，不动 `ctx.storage` 里的字节。
 * 想换内容请用 `replaceFile`。
 */
export const rename = mutation({
  args: {
    id: v.id("files"),
    title: v.string(),
    description: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.id);
    if (!file) {
      throw new ConvexError({ code: "NOT_FOUND", message: "文件不存在" });
    }
    const title = args.title.trim();
    if (title.length === 0) {
      throw new ConvexError({ code: "EMPTY_TITLE", message: "文件名不能为空" });
    }
    if (title.length > MAX_TITLE_LENGTH) {
      throw new ConvexError({
        code: "TITLE_TOO_LONG",
        message: `文件名最多 ${MAX_TITLE_LENGTH} 个字符`,
      });
    }
    const description = args.description?.trim() ?? "";
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new ConvexError({
        code: "DESCRIPTION_TOO_LONG",
        message: `描述最多 ${MAX_DESCRIPTION_LENGTH} 个字符`,
      });
    }

    // 传 `undefined` 表示删除该字段（database.ts 的 patch 会 delete key），
    // 因此描述清空后不会留下空字符串。
    await ctx.db.patch(args.id, {
      title,
      description: description || undefined,
    });
    return null;
  },
});

/**
 * 用新上传的内容替换文件字节。
 *
 * 顺序很关键：**先**登记新文件，**再**改文档，**最后**删旧文件。
 * 如果先删旧文件，中途失败会让文档指向一个不存在的 `storageId`；
 * 现在的顺序最坏情况只是留下一个孤儿文件，不会破坏数据。
 */
export const replaceFile = mutation({
  args: {
    id: v.id("files"),
    storageId: v.string(),
  },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.id);
    if (!file) {
      throw new ConvexError({ code: "NOT_FOUND", message: "文件不存在" });
    }
    const metadata = await ctx.storage.getMetadata(args.storageId);
    if (!metadata) {
      throw new ConvexError({
        code: "STORAGE_NOT_FOUND",
        message: "文件内容不存在，请重新上传",
      });
    }
    if (args.storageId === file.storageId) {
      throw new ConvexError({
        code: "SAME_CONTENT",
        message: "新文件与当前文件相同",
      });
    }
    // 新内容也不能是别的记录正在用的，否则删旧记录会连带删掉它。
    await assertStorageIdUnused(ctx, args.storageId, args.id);

    const previousStorageId = file.storageId;
    await ctx.db.patch(args.id, {
      storageId: args.storageId,
      size: metadata.size,
      // contentType 可能从有变无，用 undefined 让 patch 删除该字段。
      contentType: metadata.contentType || undefined,
    });
    // 文档已经指向新文件，旧字节可以安全删除。
    await ctx.storage.delete(previousStorageId);
    return null;
  },
});

/**
 * 删除文件：先删文档，再删存储字节。
 *
 * 顺序与 `replaceFile` 相反的理由相同——先删文档可以保证「列表里看到的
 * 文件一定还有内容」；反过来则可能让列表短暂指向已被删除的字节。
 */
export const remove = mutation({
  args: { id: v.id("files") },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.id);
    if (!file) {
      throw new ConvexError({ code: "NOT_FOUND", message: "文件不存在" });
    }
    await ctx.db.delete(args.id);
    await ctx.storage.delete(file.storageId);
    return null;
  },
});

/** 清空全部文件（文档 + 存储字节）；返回删除数量。 */
export const clear = mutation({
  args: {},
  handler: async (ctx) => {
    const files = await ctx.db.query("files").collect();
    for (const file of files) {
      await ctx.db.delete(file._id);
      await ctx.storage.delete(file.storageId);
    }
    return files.length;
  },
});
