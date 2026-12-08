/**
 * Convex-compatible document ID encoding/decoding.
 *
 * Convex document IDs appear externally as opaque strings; the official backend encoding
 * is:
 *
 *   base32( vint(tableNumber) || 16 random bytes || fletcher16(payload) )
 *
 * This file implements the same format without dependencies, for three reasons:
 * 1. `db.get(id)` must recover the table number from the ID, so the ID cannot be treated
 *    as just a random string;
 * 2. Encoding the table number into the ID makes logs, debug data, and cross-table
 *    references easier to trace;
 * 3. It matches Convex / Concave data formats, easing future data migration.
 *
 * Note: clients never parse document IDs, so this implementation only needs to keep its
 * own encoding/decoding self-consistent and its shape consistent with Convex.
 */

/** Crockford Base32 alphabet (lowercase, excluding the easily confused i/l/o/u). */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const DECODE: Record<string, number> = Object.create(null);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET[i]!] = i;

/**
 * Capture Web Crypto at module load time.
 *
 * The official workflow component temporarily sets `globalThis.crypto` to
 * undefined (Convex's backend generates IDs outside JS, so this is allowed). Vultro's
 * document IDs are generated in JS and must use the captured reference; otherwise journal
 * writes inside the component will crash.
 */
const webCrypto: Crypto | undefined =
  typeof globalThis.crypto !== "undefined" ? globalThis.crypto : undefined;

/** Random internal ID is always 16 bytes (128 bits). */
export const INTERNAL_ID_LENGTH = 16;
/** Shortest encoded length when table number is 1 (1 + 16 + 2 bytes -> 31 Base32 chars). */
export const MIN_ENCODED_ID_LENGTH = 31;
/** Maximum length when the table number is large. */
export const MAX_ENCODED_ID_LENGTH = 37;

export interface DocumentIdParts {
  /** Table number, corresponding to `_vultro_tables.number`. */
  tableNumber: number;
  /** 16-byte random segment, ensuring ID uniqueness within the same table. */
  internalId: Uint8Array;
}

/**
 * Encode bytes using Crockford Base32.
 *
 * Emit one character per 5 bits; pad the final group with zeros on the right if it has
 * fewer than 5 bits. No `=` padding is added.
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

/** Decode Crockford Base32, case-insensitively, allowing optional `-` separators. */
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

/** Quickly check whether a string contains only valid Base32 characters. */
export function isValidBase32(value: string): boolean {
  const clean = value.replace(/-/g, "").toLowerCase();
  if (clean.length === 0) return false;
  for (const char of clean) if (DECODE[char] === undefined) return false;
  return true;
}

/**
 * Encode uint32 using Convex's prefix-free VInt format.
 *
 * Format (big-endian; the high bits of the first byte indicate the number of following
 * bytes): 0xxxxxxx -> 1 byte 10xxxxxx xxxxxxxx -> 2 bytes 110xxxxx xxxxxxxx xxxxxxxx -> 3
 * bytes 1110xxxx ... -> 4 bytes 11110xxx ... -> 5 bytes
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
  // Note: JavaScript bitwise operations wrap at 32 bits; `value >>> 32` does not yield 0.
  // The target value here is uint32, so the first byte of the 5-byte form is always 0xf0.
  return Uint8Array.of(
    0xf0,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );
}

/** Decode a VInt, returning the value and the number of bytes consumed. */
export function vintDecode(
  data: Uint8Array,
  offset = 0,
): { value: number; bytesRead: number } {
  const first = data[offset];
  if (first === undefined) throw new Error("Truncated VInt");

  // Count the leading 1s in the first byte to determine the total byte count.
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
 * Fletcher-16 checksum.
 *
 * The algorithm detects single-byte errors and most transposition errors, is cheap to
 * compute, and fits well at the end of an ID.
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

/** Verify the Fletcher-16 checksum of data. */
export function verifyFletcher16(data: Uint8Array, checksum: Uint8Array): boolean {
  if (checksum.length !== 2) return false;
  const actual = fletcher16(data);
  return actual[0] === checksum[0] && actual[1] === checksum[1];
}

/** Generate 16 cryptographically secure random bytes as the document's internal ID. */
export function generateInternalId(): Uint8Array {
  const bytes = new Uint8Array(INTERNAL_ID_LENGTH);
  if (webCrypto) {
    webCrypto.getRandomValues(bytes);
  } else {
    // Fall back to Math.random in extreme environments (no Web Crypto) so IDs remain
    // unique.
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return bytes;
}

/** Encode table number + random segment into a Convex-style document ID. */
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

/** Decode and validate a document ID; any format/checksum problem throws. */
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

/** Determine whether a string is a valid document ID. */
export function isValidDocumentId(value: string): boolean {
  try {
    decodeDocumentId(value);
    return true;
  } catch {
    return false;
  }
}

/** Generate a new document ID for the given table. */
export function newDocumentId(tableNumber: number): string {
  return encodeDocumentId(tableNumber, generateInternalId());
}
