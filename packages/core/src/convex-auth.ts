/** 接入官方 Convex Auth 组件签发的 ES256 会话令牌。 */
import { createPrivateKey, createPublicKey } from "node:crypto";
import { exportJWK, jwtVerify, SignJWT, calculateJwkThumbprint } from "jose";

/** 可由运行适配器通过秘密配置提供的 Auth 签名材料。 */
export interface ConvexAuthOptions {
  /** 对应 CONVEX_CLOUD_URL，例如 https://example.test/convex。 */
  url: string;
  /** 持久化的 P-256 PKCS#8 私钥，切勿放在客户端或仓库。 */
  privateKey: string;
}

/** 从部署绑定读取 Auth 配置；不设置私钥时保持匿名模式。 */
export function convexAuthOptions(
  privateKey?: string,
  url?: string,
): ConvexAuthOptions | undefined {
  if (!privateKey) return undefined;
  if (!url)
    throw new Error(
      "CONVEX_CLOUD_URL is required with VULTRO_AUTH_PRIVATE_KEY",
    );
  return { privateKey, url };
}

/** 官方 Auth 组件交给签名器的会话声明。 */
export interface SignSessionToken {
  claims: { sub?: unknown; aud?: unknown };
  expiresInSeconds: number;
}

const audience = "convex-auth";
const algorithm = "ES256";

/** 初始化签名、验签及 JWKS。签名权限只交给名为 auth 的服务端组件。 */
export async function createConvexAuth(options: ConvexAuthOptions) {
  const url = new URL(options.url);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("CONVEX_CLOUD_URL must be an HTTP(S) base URL");
  }
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  ) {
    throw new Error("Convex Auth requires HTTPS outside loopback development");
  }
  const issuer = url.href.replace(/\/+$/, "") + "/components/auth";
  const privateKey = createPrivateKey(options.privateKey);
  if (
    privateKey.asymmetricKeyType !== "ec" ||
    privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  ) {
    throw new Error(
      "VULTRO_AUTH_PRIVATE_KEY must be an ES256 (P-256) private key",
    );
  }
  const publicKey = createPublicKey(privateKey);
  const jwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(jwk);

  return {
    jwks: { keys: [{ ...jwk, alg: algorithm, use: "sig", kid }] },
    async sign({
      claims,
      expiresInSeconds,
    }: SignSessionToken): Promise<string> {
      if (
        typeof claims?.sub !== "string" ||
        !claims.sub ||
        claims.aud !== audience ||
        !Number.isInteger(expiresInSeconds) ||
        expiresInSeconds < 1 ||
        expiresInSeconds > 3600
      ) {
        throw new Error("Invalid Convex Auth session claims or token lifetime");
      }
      return await new SignJWT({})
        .setProtectedHeader({ alg: algorithm, kid })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(claims.sub)
        .setIssuedAt()
        .setExpirationTime(`${expiresInSeconds}s`)
        .sign(privateKey);
    },
    async verify(token: string) {
      try {
        const { payload } = await jwtVerify(token, publicKey, {
          algorithms: [algorithm],
          issuer,
          audience,
          requiredClaims: ["sub", "exp"],
        });
        if (!payload.sub) return null;
        return {
          issuer,
          subject: payload.sub,
          tokenIdentifier: `${issuer}|${payload.sub}`,
          vultroSessionExpiresAt: payload.exp! * 1000,
        };
      } catch {
        return null;
      }
    },
  };
}
