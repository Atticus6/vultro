import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  createHttpApi,
  createJwksVerifier,
  query,
  type UserIdentity,
} from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function encodeJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function createSignedToken(options: {
  privateKey: CryptoKey;
  payload: Record<string, unknown>;
}) {
  const header = encodeJson({ alg: "RS256", kid: "test-key", typ: "JWT" });
  const payload = encodeJson(options.payload);
  const data = new TextEncoder().encode(`${header}.${payload}`);
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", options.privateKey, data),
  );
  return `${header}.${payload}.${base64Url(signature)}`;
}

async function keyMaterial() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { privateKey: pair.privateKey, publicJwk };
}

describe("createJwksVerifier", () => {
  test("verifies the signature and maps a Convex UserIdentity", async () => {
    const { privateKey, publicJwk } = await keyMaterial();
    let fetchCount = 0;
    const verifier = createJwksVerifier({
      jwksUri: "https://auth.example/jwks",
      issuer: "https://auth.example",
      audience: "my-app",
      fetchImpl: (async () => {
        fetchCount += 1;
        return Response.json({
          keys: [{ ...publicJwk, kid: "test-key", alg: "RS256", use: "sig" }],
        });
      }) as unknown as typeof fetch,
    });

    const token = await createSignedToken({
      privateKey,
      payload: {
        iss: "https://auth.example",
        sub: "user_1",
        aud: "my-app",
        exp: Math.floor(Date.now() / 1000) + 600,
        email: "a@example.com",
        email_verified: true,
        name: "Alice",
        org: "acme",
      },
    });

    const identity = await verifier(token);
    expect(identity).toMatchObject({
      subject: "user_1",
      issuer: "https://auth.example",
      tokenIdentifier: "https://auth.example|user_1",
      email: "a@example.com",
      emailVerified: true,
      name: "Alice",
      customClaims: { org: "acme" },
    });

    // The second verification hits the JWKS cache.
    await verifier(token);
    expect(fetchCount).toBe(1);
  });

  test("an expired token / wrong audience / bad signature returns null", async () => {
    const { privateKey, publicJwk } = await keyMaterial();
    const verifier = createJwksVerifier({
      jwksUri: "https://auth.example/jwks",
      issuer: "https://auth.example",
      audience: "my-app",
      fetchImpl: (async () =>
        Response.json({
          keys: [{ ...publicJwk, kid: "test-key", alg: "RS256" }],
        })) as unknown as typeof fetch,
    });

    const expired = await createSignedToken({
      privateKey,
      payload: {
        iss: "https://auth.example",
        sub: "user_1",
        aud: "my-app",
        exp: Math.floor(Date.now() / 1000) - 10,
      },
    });
    expect(await verifier(expired)).toBeNull();

    const wrongAudience = await createSignedToken({
      privateKey,
      payload: {
        iss: "https://auth.example",
        sub: "user_1",
        aud: "other-app",
        exp: Math.floor(Date.now() / 1000) + 600,
      },
    });
    expect(await verifier(wrongAudience)).toBeNull();

    const valid = await createSignedToken({
      privateKey,
      payload: {
        iss: "https://auth.example",
        sub: "user_1",
        aud: "my-app",
        exp: Math.floor(Date.now() / 1000) + 600,
      },
    });
    const [header, payload] = valid.split(".");
    expect(await verifier(`${header}.${payload}.AAAA`)).toBeNull();
    expect(await verifier("not-a-jwt")).toBeNull();
  });
});

describe("HTTP API identity", () => {
  const schema = defineSchema({
    notes: defineTable({ text: v.string() }),
  });

  const modules = {
    notes: {
      whoami: query({
        args: {},
        handler: async (ctx: any) => ctx.auth.getUserIdentity(),
      }),
    },
  };

  const identity: UserIdentity = {
    subject: "user_1",
    issuer: "https://auth.example",
    tokenIdentifier: "https://auth.example|user_1",
    email: "a@example.com",
  };

  test("a valid Bearer token is injected into ctx.auth and an invalid one returns 401", async () => {
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      verifyToken: async (token) => (token === "good" ? identity : null),
    });
    try {
      expect(await runtime.authenticate("bad")).toBeNull();

      const api = createHttpApi(runtime);
      const authorized = await api(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer good" },
          body: JSON.stringify({ path: "notes:whoami", args: [{}] }),
        }),
      );
      expect(authorized.status).toBe(200);
      const body = (await authorized.json()) as { value: unknown };
      expect(body.value).toMatchObject({ tokenIdentifier: identity.tokenIdentifier });
      const unauthorized = await api(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer bad" },
          body: JSON.stringify({ path: "notes:whoami", args: [{}] }),
        }),
      );
      expect(unauthorized.status).toBe(401);
    } finally {
      db.close();
    }
  });
});
