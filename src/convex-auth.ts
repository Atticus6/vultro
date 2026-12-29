/** 接入官方 Convex Auth 组件签发的 ES256 会话令牌（仅使用 Node/WebCrypto 内置能力）。 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as signPayload,
  verify as verifyPayload,
} from "node:crypto";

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

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 按 RFC 7638 计算 EC 公钥 JWK Thumbprint。 */
function jwkThumbprint(jwk: {
  kty: string;
  crv: string;
  x: string;
  y: string;
}): string {
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  return createHash("sha256").update(canonical).digest("base64url");
}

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
  const exported = publicKey.export({ format: "jwk" });
  if (
    exported.kty !== "EC" ||
    exported.crv !== "P-256" ||
    typeof exported.x !== "string" ||
    typeof exported.y !== "string"
  ) {
    throw new Error("VULTRO_AUTH_PRIVATE_KEY must export an EC P-256 JWK");
  }
  const jwk = {
    kty: exported.kty,
    crv: exported.crv,
    x: exported.x,
    y: exported.y,
  };
  const kid = jwkThumbprint(jwk);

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
      const issuedAt = Math.floor(Date.now() / 1000);
      const header = { alg: algorithm, kid };
      const payload = {
        iss: issuer,
        aud: audience,
        sub: claims.sub,
        iat: issuedAt,
        exp: issuedAt + expiresInSeconds,
      };
      const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
      const signature = signPayload(
        "sha256",
        new TextEncoder().encode(signingInput),
        {
          key: privateKey,
          dsaEncoding: "ieee-p1363",
        },
      );
      return `${signingInput}.${signature.toString("base64url")}`;
    },
    async verify(token: string) {
      try {
        const parts = token.split(".");
        if (parts.length !== 3) return null;
        const [encodedHeader, encodedPayload, encodedSignature] = parts;
        if (!encodedHeader || !encodedPayload || !encodedSignature) return null;
        const header: unknown = JSON.parse(
          Buffer.from(encodedHeader, "base64url").toString("utf8"),
        );
        if (
          !isRecord(header) ||
          header.alg !== algorithm ||
          header.kid !== kid
        ) {
          return null;
        }
        const signatureValid = verifyPayload(
          "sha256",
          new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
          { key: publicKey, dsaEncoding: "ieee-p1363" },
          Uint8Array.from(Buffer.from(encodedSignature, "base64url")),
        );
        if (!signatureValid) return null;
        const payload: unknown = JSON.parse(
          Buffer.from(encodedPayload, "base64url").toString("utf8"),
        );
        if (!isRecord(payload)) return null;
        const aud = payload.aud;
        const audienceMatches =
          typeof aud === "string"
            ? aud === audience
            : Array.isArray(aud) && aud.some((value) => value === audience);
        if (
          payload.iss !== issuer ||
          !audienceMatches ||
          typeof payload.sub !== "string" ||
          !payload.sub ||
          typeof payload.exp !== "number" ||
          payload.exp * 1000 <= Date.now()
        ) {
          return null;
        }
        return {
          issuer,
          subject: payload.sub,
          tokenIdentifier: `${issuer}|${payload.sub}`,
          vultroSessionExpiresAt: payload.exp * 1000,
        };
      } catch {
        return null;
      }
    },
  };
}
