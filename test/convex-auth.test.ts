/** Convex Auth 会话令牌签名与验签（不依赖 jose）。 */
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { createConvexAuth, convexAuthOptions } from "../src/convex-auth.ts";

function testPrivateKey(): string {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  return privateKey;
}

describe("convex auth", () => {
  test("签发 ES256 令牌并可通过公开 JWKS 验签", async () => {
    const options = convexAuthOptions(
      testPrivateKey(),
      "http://localhost:5173/convex",
    );
    expect(options).toBeDefined();
    const auth = await createConvexAuth(options!);
    const jwk = auth.jwks.keys[0]!;
    expect(jwk).toMatchObject({
      kty: "EC",
      crv: "P-256",
      alg: "ES256",
      use: "sig",
      kid: expect.any(String),
    });

    const token = await auth.sign({
      claims: { sub: "user_123", aud: "convex-auth" },
      expiresInSeconds: 60,
    });
    expect(token.split(".")).toHaveLength(3);
    const identity = await auth.verify(token);
    expect(identity).toMatchObject({
      subject: "user_123",
      tokenIdentifier: "http://localhost:5173/convex/components/auth|user_123",
    });

    const [header, payload, signature] = token.split(".");
    const tampered = `${header}.${payload}.${signature!.slice(0, -2)}AA`;
    expect(await auth.verify(tampered)).toBeNull();
    expect(await auth.verify("not-a-token")).toBeNull();
  });

  test("缺少私钥时不启用 Auth，且校验 URL 配置", () => {
    expect(
      convexAuthOptions(undefined, "http://localhost/convex"),
    ).toBeUndefined();
    expect(() => convexAuthOptions(testPrivateKey(), undefined)).toThrow(
      /CONVEX_CLOUD_URL/,
    );
  });
});
