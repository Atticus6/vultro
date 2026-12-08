import { describe, expect, test } from "bun:test";
import {
  base32Decode,
  base32Encode,
  decodeDocumentId,
  encodeDocumentId,
  fletcher16,
  generateInternalId,
  newDocumentId,
  vintDecode,
  vintEncode,
} from "../src/id-codec.ts";

describe("Convex-compatible document IDs", () => {
  test("VInt round-trips on boundary values", () => {
    const values = [
      0, 1, 127, 128, 16383, 16384, 2_000_000, 268_435_455, 2_000_000_000, 0xffffffff,
    ];
    for (const value of values) {
      const encoded = vintEncode(value);
      const decoded = vintDecode(encoded, 0);
      expect(decoded.value).toBe(value);
      expect(decoded.bytesRead).toBe(encoded.length);
    }
  });

  test("base32 round-trips arbitrary bytes", () => {
    for (let i = 0; i < 20; i++) {
      const bytes = generateInternalId();
      const encoded = base32Encode(bytes);
      const decoded = base32Decode(encoded);
      expect([...decoded]).toEqual([...bytes]);
    }
  });

  test("the Fletcher16 checksum is stable", () => {
    const data = new TextEncoder().encode("vultro");
    const checksum = fletcher16(data);
    expect(checksum.length).toBe(2);
    expect([...fletcher16(data)]).toEqual([...checksum]);
  });

  test("document ID encode/decode preserves the table number and random part", () => {
    for (const tableNumber of [1, 2, 127, 128, 16383, 16384, 1_000_000]) {
      const internalId = generateInternalId();
      const id = encodeDocumentId(tableNumber, internalId);
      const decoded = decodeDocumentId(id);
      expect(decoded.tableNumber).toBe(tableNumber);
      expect([...decoded.internalId]).toEqual([...internalId]);
    }
  });

  test("an ID with table number 1 has the Convex length (31 characters)", () => {
    expect(newDocumentId(1).length).toBe(31);
  });

  test("a tampered ID triggers a checksum error", () => {
    const id = newDocumentId(1);
    const tampered = (id[0] === "0" ? "1" : "0") + id.slice(1);
    expect(() => decodeDocumentId(tampered)).toThrow(/checksum|Invalid/i);
  });
});
