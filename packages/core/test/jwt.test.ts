import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { DeploymentJwtSigner, readDeploymentPrivateKey } from "../src/jwt.ts";

/**
 * Deployment JWT 签发器测试。
 *
 * Convex Auth v2 依赖 `ctx.auth.signJwt()`：组件签发短期 access token，
 * 公钥通过 JWKS 暴露。这里覆盖签名 / 验签、过期、篡改、TTL 上限以及
 * 固定私钥注入（多实例场景）。
 */

afterEach(() => {
  setSystemTime();
});

describe("DeploymentJwtSigner", () => {
  test("签发 ES256 token 并可验签，JWKS 不泄露私钥", async () => {
    const signer = new DeploymentJwtSigner();
    const token = await signer.signJwt({
      claims: { sub: "session-1", aud: "convex-auth" },
      expiresInSeconds: 60,
      issuer: "https://example.test/components/auth",
    });

    const verified = await signer.verify(token);
    expect(verified?.payload).toEqual(
      expect.objectContaining({
        sub: "session-1",
        aud: "convex-auth",
        iss: "https://example.test/components/auth",
      }),
    );
    expect(typeof verified?.payload.iat).toBe("number");
    expect(typeof verified?.payload.exp).toBe("number");

    const jwks = await signer.jwks();
    expect(jwks.keys).toHaveLength(1);
    const key = jwks.keys[0] as JsonWebKey & { kid?: string; alg?: string };
    expect(key.kty).toBe("EC");
    expect(key.crv).toBe("P-256");
    expect(key.alg).toBe("ES256");
    expect(key.kid).toBe("vultro-deployment");
    // 私钥字段绝不能出现在公钥文档里。
    expect((key as { d?: string }).d).toBeUndefined();
  });

  test("篡改 payload / signature 后验签失败", async () => {
    const signer = new DeploymentJwtSigner();
    const token = await signer.signJwt({
      claims: { sub: "session-1" },
      expiresInSeconds: 60,
      issuer: "https://example.test",
    });
    const [header, payloadPart, signature] = token.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ sub: "admin", iss: "https://example.test" }),
    ).toString("base64url");

    expect(await signer.verify(`${header}.${forgedPayload}.${signature}`)).toBeNull();

    // 修改解码后的签名字节，避免 base64url 尾部填充位被宽松解码忽略。
    const signatureBase64 = (signature ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const signatureBytes = Uint8Array.from(
      atob(signatureBase64.padEnd(Math.ceil(signatureBase64.length / 4) * 4, "=")),
      (char) => char.charCodeAt(0),
    );
    signatureBytes[0] = (signatureBytes[0] ?? 0) ^ 0x01;
    const tamperedSignature = btoa(
      Array.from(signatureBytes, (byte) => String.fromCharCode(byte)).join(""),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(
      await signer.verify(`${header}.${payloadPart}.${tamperedSignature}`),
    ).toBeNull();
  });

  test("过期 token 不再有效", async () => {
    setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const signer = new DeploymentJwtSigner();
    const token = await signer.signJwt({
      claims: { sub: "session-1" },
      expiresInSeconds: 30,
      issuer: "https://example.test",
    });
    expect(await signer.verify(token)).not.toBeNull();

    // 把系统时间推进到 exp 之后。
    setSystemTime(new Date("2030-01-01T00:01:00Z"));
    expect(await signer.verify(token)).toBeNull();
  });

  test("拒绝非法 TTL：0、负数、超过 1 小时", async () => {
    const signer = new DeploymentJwtSigner();
    const base = { claims: { sub: "x" }, issuer: "https://example.test" };
    await expect(signer.signJwt({ ...base, expiresInSeconds: 0 })).rejects.toThrow(
      /positive/,
    );
    await expect(signer.signJwt({ ...base, expiresInSeconds: -1 })).rejects.toThrow(
      /positive/,
    );
    await expect(signer.signJwt({ ...base, expiresInSeconds: 0.5 })).rejects.toThrow(
      /at least 1 second/,
    );
    await expect(
      signer.signJwt({ ...base, expiresInSeconds: 60 * 60 + 1 }),
    ).rejects.toThrow(/1 hour/);
    // NaN / Infinity 会让 exp 变成 null，等价于永不过期。
    await expect(signer.signJwt({ ...base, expiresInSeconds: NaN })).rejects.toThrow(
      /finite/,
    );
    await expect(
      signer.signJwt({ ...base, expiresInSeconds: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow(/finite/);
  });

  test("claims 不能覆盖 iss / iat / exp", async () => {
    const signer = new DeploymentJwtSigner();
    setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const token = await signer.signJwt({
      claims: {
        sub: "session-1",
        iss: "https://evil.test",
        exp: 1,
        iat: 1,
      },
      expiresInSeconds: 60,
      issuer: "https://example.test",
    });
    const verified = await signer.verify(token);
    expect(verified?.payload.iss).toBe("https://example.test");
    expect(verified?.payload.exp).toBe(Math.floor(Date.now() / 1000) + 60);
    expect(verified?.payload.iat).toBe(Math.floor(Date.now() / 1000));
  });

  test("注入固定私钥后，不同实例可以互相验签", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const privateJwk = (await crypto.subtle.exportKey(
      "jwk",
      pair.privateKey,
    )) as JsonWebKey;

    const first = new DeploymentJwtSigner(privateJwk);
    const second = new DeploymentJwtSigner(privateJwk);
    const token = await first.signJwt({
      claims: { sub: "shared-session" },
      expiresInSeconds: 60,
      issuer: "https://example.test",
    });

    const verified = await second.verify(token);
    expect(verified?.payload.sub).toBe("shared-session");
    // 两个实例导出的公钥完全一致。
    expect(await second.jwks()).toEqual(await first.jwks());
  });

  test("readDeploymentPrivateKey 校验环境变量格式", () => {
    expect(readDeploymentPrivateKey(undefined)).toBeUndefined();
    expect(readDeploymentPrivateKey("  ")).toBeUndefined();
    expect(() => readDeploymentPrivateKey("{}")).toThrow(/private JWK/);
    expect(() => readDeploymentPrivateKey("not json")).toThrow();
  });
});
