/**
 * Convex 兼容的文档 ID 编解码。
 *
 * Convex 的文档 ID 对外表现为不透明字符串，官方后端的编码格式为：
 *
 *   base32( vint(tableNumber) || 16 字节随机数 || fletcher16(payload) )
 *
 * 本文件用无依赖的方式实现同样格式，原因有三点：
 * 1. `db.get(id)` 需要从 ID 反推出表号，不能只把 ID 当作随机字符串；
 * 2. 表号编码进 ID 后，日志、调试数据和跨表引用都更容易排查；
 * 3. 与 Convex / Concave 的数据格式保持一致，方便将来迁移数据。
 *
 * 注意：客户端从不解析文档 ID，因此这里的实现只要保证自身编码/解码自洽，
 * 且形状与 Convex 一致即可。
 */

/** Crockford Base32 字母表（小写，去掉了容易混淆的 i/l/o/u）。 */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const DECODE: Record<string, number> = Object.create(null);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET[i]!] = i;

/**
 * 在模块加载时捕获 Web Crypto。
 *
 * 官方 workflow 组件执行 handler 时会临时把 `globalThis.crypto` 设为
 * undefined（Convex 后端在 JS 之外生成 ID，所以允许这样做）。Vultro 的
 * 文档 ID 在 JS 内生成，必须使用捕获到的引用，否则组件里的 journal
 * 写入会崩溃。
 */
const webCrypto: Crypto | undefined =
  typeof globalThis.crypto !== "undefined" ? globalThis.crypto : undefined;

/** 随机内部 ID 固定 16 字节（128 位）。 */
export const INTERNAL_ID_LENGTH = 16;
/** 表号为 1 时编码后的最短长度（1 + 16 + 2 字节 -> 31 个 Base32 字符）。 */
export const MIN_ENCODED_ID_LENGTH = 31;
/** 表号很大时的最长长度。 */
export const MAX_ENCODED_ID_LENGTH = 37;

export interface DocumentIdParts {
  /** 表号，对应 `_vultro_tables.number`。 */
  tableNumber: number;
  /** 16 字节随机段，保证同一表内 ID 唯一。 */
  internalId: Uint8Array;
}

/**
 * 使用 Crockford Base32 编码字节。
 *
 * 每 5 位输出一个字符；最后一组不足 5 位时在右侧补 0。不添加 `=` padding。
 */
export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** 解码 Crockford Base32，大小写不敏感，并允许可选的分隔符 `-`。 */
export function base32Decode(value: string): Uint8Array {
  const clean = value.replace(/-/g, "").toLowerCase();
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const digit = DECODE[char];
    if (digit === undefined) throw new Error(`Invalid base32 character: ${char}`);
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >>> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** 快速校验字符串是否只包含合法 Base32 字符。 */
export function isValidBase32(value: string): boolean {
  const clean = value.replace(/-/g, "").toLowerCase();
  if (clean.length === 0) return false;
  for (const char of clean) if (DECODE[char] === undefined) return false;
  return true;
}

/**
 * 使用 Convex 的 prefix-free VInt 格式编码 uint32。
 *
 * 格式（大端，首字节的高位表示后续字节数）：
 *   0xxxxxxx                             -> 1 字节
 *   10xxxxxx xxxxxxxx                    -> 2 字节
 *   110xxxxx xxxxxxxx xxxxxxxx           -> 3 字节
 *   1110xxxx ...                         -> 4 字节
 *   11110xxx ...                         -> 5 字节
 */
export function vintEncode(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`VInt value must be a uint32, got ${value}`);
  }
  if (value < 0x80) return Uint8Array.of(value);
  if (value < 0x4000) {
    return Uint8Array.of(0x80 | (value >>> 8), value & 0xff);
  }
  if (value < 0x200000) {
    return Uint8Array.of(0xc0 | (value >>> 16), (value >>> 8) & 0xff, value & 0xff);
  }
  if (value < 0x10000000) {
    return Uint8Array.of(
      0xe0 | (value >>> 24),
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    );
  }
  // 注意：JavaScript 的位运算按 32 位取模，`value >>> 32` 并不会得到 0。
  // 这里的目标值是 uint32，5 字节形式的首字节固定为 0xf0。
  return Uint8Array.of(
    0xf0,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );
}

/** 解码 VInt，返回数值与消耗的字节数。 */
export function vintDecode(
  data: Uint8Array,
  offset = 0,
): { value: number; bytesRead: number } {
  const first = data[offset];
  if (first === undefined) throw new Error("Truncated VInt");

  // 数一数首字节开头有多少个连续的 1，决定总字节数。
  let leading = 0;
  for (let mask = 0x80; mask !== 0 && (first & mask) !== 0; mask >>>= 1) {
    leading++;
  }
  if (leading > 4) throw new Error("Invalid VInt prefix");

  const payloadBits = 7 - leading;
  let value = first & ((1 << payloadBits) - 1);
  const following = leading;
  if (offset + 1 + following > data.length) throw new Error("Truncated VInt");
  for (let i = 0; i < following; i++) {
    value = value * 256 + data[offset + 1 + i]!;
  }
  return { value, bytesRead: 1 + following };
}

/**
 * Fletcher-16 校验和。
 *
 * 该算法对单字节错误和大部分换位错误敏感，计算成本低，适合塞进 ID 尾部。
 */
export function fletcher16(data: Uint8Array): Uint8Array {
  let sum1 = 0;
  let sum2 = 0;
  for (const byte of data) {
    sum1 = (sum1 + byte) % 255;
    sum2 = (sum2 + sum1) % 255;
  }
  return Uint8Array.of(sum1, sum2);
}

/** 校验数据的 Fletcher-16 校验和。 */
export function verifyFletcher16(data: Uint8Array, checksum: Uint8Array): boolean {
  if (checksum.length !== 2) return false;
  const actual = fletcher16(data);
  return actual[0] === checksum[0] && actual[1] === checksum[1];
}

/** 生成 16 字节加密安全随机数，作为文档内部 ID。 */
export function generateInternalId(): Uint8Array {
  const bytes = new Uint8Array(INTERNAL_ID_LENGTH);
  if (webCrypto) {
    webCrypto.getRandomValues(bytes);
  } else {
    // 极端环境（没有 Web Crypto）用 Math.random 兜底，保证 ID 仍然唯一。
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return bytes;
}

/** 把表号 + 随机段编码成 Convex 风格的文档 ID。 */
export function encodeDocumentId(tableNumber: number, internalId: Uint8Array): string {
  if (internalId.length !== INTERNAL_ID_LENGTH) {
    throw new Error(
      `Internal ID must be ${INTERNAL_ID_LENGTH} bytes, got ${internalId.length}`,
    );
  }
  if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 0xffffffff) {
    throw new Error(`Table number must be between 1 and 2^32-1, got ${tableNumber}`);
  }

  const tableBytes = vintEncode(tableNumber);
  const payload = new Uint8Array(tableBytes.length + INTERNAL_ID_LENGTH);
  payload.set(tableBytes, 0);
  payload.set(internalId, tableBytes.length);

  const checksum = fletcher16(payload);
  const encoded = new Uint8Array(payload.length + checksum.length);
  encoded.set(payload, 0);
  encoded.set(checksum, payload.length);
  return base32Encode(encoded);
}

/** 解码并校验文档 ID；任何格式/校验和问题都会抛错。 */
export function decodeDocumentId(encoded: string): DocumentIdParts {
  if (encoded.length < MIN_ENCODED_ID_LENGTH || encoded.length > MAX_ENCODED_ID_LENGTH) {
    throw new Error(
      `Invalid document ID length: ${encoded.length} (expected ${MIN_ENCODED_ID_LENGTH}-${MAX_ENCODED_ID_LENGTH})`,
    );
  }
  if (!isValidBase32(encoded)) {
    throw new Error("Invalid document ID: contains invalid base32 characters");
  }

  const bytes = base32Decode(encoded);
  if (bytes.length < 19) {
    throw new Error(`Invalid document ID: decoded to ${bytes.length} bytes`);
  }

  const checksum = bytes.slice(bytes.length - 2);
  const payload = bytes.slice(0, bytes.length - 2);
  if (!verifyFletcher16(payload, checksum)) {
    throw new Error("Invalid document ID: checksum verification failed");
  }

  const { value: tableNumber, bytesRead } = vintDecode(payload, 0);
  const internalId = payload.slice(bytesRead);
  if (internalId.length !== INTERNAL_ID_LENGTH) {
    throw new Error("Invalid document ID: malformed internal ID");
  }
  return { tableNumber, internalId };
}

/** 判断一个字符串是否是合法文档 ID。 */
export function isValidDocumentId(value: string): boolean {
  try {
    decodeDocumentId(value);
    return true;
  } catch {
    return false;
  }
}

/** 为指定表生成一个新的文档 ID。 */
export function newDocumentId(tableNumber: number): string {
  return encodeDocumentId(tableNumber, generateInternalId());
}
