import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { DeploymentJwtSigner, readDeploymentPrivateKey } from "../src/jwt.ts";

/**
 * Tests for the deployment JWT issuer.
 *
 * Convex Auth v2 relies on `ctx.auth.signJwt()`: the component issues short-lived
 * access tokens and exposes the public keys through JWKS. This covers signing /
 * verification, expiry, tampering, the TTL ceiling and fixed private key injection
 * (the multi-instance case).
 */

afterEach(() => {
  setSystemTime();
});

describe("DeploymentJwtSigner", () => {
  test("issues an ES256 token that verifies, without leaking the private key in JWKS", async () => {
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
    // Private key fields must never appear in the public document.
    expect((key as { d?: string }).d).toBeUndefined();
  });

  test("verification fails after tampering with the payload / signature", async () => {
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

    // Mutate the decoded signature bytes so base64url trailing padding bits cannot be
    // swallowed by a lenient decoder.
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

  test("an expired token is no longer valid", async () => {
    setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const signer = new DeploymentJwtSigner();
    const token = await signer.signJwt({
      claims: { sub: "session-1" },
      expiresInSeconds: 30,
      issuer: "https://example.test",
    });
    expect(await signer.verify(token)).not.toBeNull();

    // Move the system clock past exp.
    setSystemTime(new Date("2030-01-01T00:01:00Z"));
    expect(await signer.verify(token)).toBeNull();
  });

  test("rejects illegal TTLs: 0, negative and over one hour", async () => {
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
    // NaN / Infinity would turn exp into null, which means never expiring.
    await expect(signer.signJwt({ ...base, expiresInSeconds: NaN })).rejects.toThrow(
      /finite/,
    );
    await expect(
      signer.signJwt({ ...base, expiresInSeconds: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow(/finite/);
  });

  test("claims cannot override iss / iat / exp", async () => {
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

  test("with a fixed private key injected, different instances verify each other", async () => {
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
    // Both instances export exactly the same public key.
    expect(await second.jwks()).toEqual(await first.jwks());
  });

  test("readDeploymentPrivateKey validates the environment variable format", () => {
    expect(readDeploymentPrivateKey(undefined)).toBeUndefined();
    expect(readDeploymentPrivateKey("  ")).toBeUndefined();
    expect(() => readDeploymentPrivateKey("{}")).toThrow(/private JWK/);
    expect(() => readDeploymentPrivateKey("not json")).toThrow();
  });
});
