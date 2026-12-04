/**
 * ============================================================================
 * JWT 身份（ctx.auth）
 * ============================================================================
 *
 * Convex 的 `ctx.auth.getUserIdentity()` 返回经过验签的 JWT 身份。Vultro 之前
 * 只支持测试注入；这里补上真正的 JWT 校验：
 *
 * - 支持 RS256 / RS384 / RS512、ES256 / ES384 / ES512、EdDSA；
 * - JWKS 从 `<domain>/.well-known/jwks.json` 获取并缓存；
 * - 校验 `exp` / `nbf` / `iss` / `aud`，并按 Convex 的 UserIdentity 形状
 *   映射 `subject` / `issuer` / `tokenIdentifier` / `email` 等字段；
 * - 失败返回 `null`，由 HTTP / WebSocket 层决定返回 401 或 AuthError。
 *
 * 核心理念：**绝不把未验签的 JWT 当作身份**。没有配置 verifier 时，
 * `getUserIdentity()` 仍然返回 null，而不是信任 Authorization 头。
 */

/** 与 Convex `UserIdentity` 对齐的身份结构。 */
export interface UserIdentity {
  subject: string;
  issuer: string;
  tokenIdentifier: string;
  name?: string;
  givenName?: string;
  familyName?: string;
  nickname?: string;
  preferredUsername?: string;
  profileUrl?: string;
  pictureUrl?: string;
  email?: string;
  emailVerified?: boolean;
  gender?: string;
  birthday?: string;
  timezone?: string;
  language?: string;
  phoneNumber?: string;
  phoneNumberVerified?: boolean;
  address?: string;
  updatedAt?: string;
  customClaims?: Record<string, unknown>;
}

/** 校验 Bearer token；返回 null 表示无效。 */
export type TokenVerifier = (token: string) => Promise<UserIdentity | null>;

export interface JwksVerifierOptions {
  /** JWKS 地址；也可以传 issuer/domain 自动拼 `/.well-known/jwks.json`。 */
  jwksUri?: string;
  /** issuer 基地址，例如 `https://example.clerk.accounts.dev`。 */
  domain?: string;
  /** 要求匹配的 `iss`。 */
  issuer?: string;
  /** 要求匹配的 `aud`（字符串或数组）。 */
  audience?: string | string[];
  /** JWKS 缓存时间，默认 5 分钟。 */
  cacheTtlMs?: number;
  /** 测试注入的 fetch。 */
  fetchImpl?: typeof fetch;
}

interface Jwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

interface JwksCache {
  keys: Map<string, Jwk>;
  expiresAt: number;
}

const STANDARD_CLAIMS = new Set([
  "iss",
  "sub",
  "aud",
  "exp",
  "nbf",
  "iat",
  "jti",
  "azp",
  "name",
  "given_name",
  "family_name",
  "nickname",
  "preferred_username",
  "profile",
  "picture",
  "email",
  "email_verified",
  "gender",
  "birthdate",
  "zoneinfo",
  "locale",
  "phone_number",
  "phone_number_verified",
  "address",
  "updated_at",
]);

/**
 * 创建一个基于 JWKS 的 JWT verifier。
 *
 * 这个函数不会立即发网络请求；第一次校验 token 时才拉取 JWKS，并按
 * `cacheTtlMs` 缓存。密钥轮换后最多等待一个缓存周期。
 */
export function createJwksVerifier(options: JwksVerifierOptions): TokenVerifier {
  const fetchImpl = options.fetchImpl ?? fetch;
  const jwksUri =
    options.jwksUri ??
    (options.domain
      ? `${options.domain.replace(/\/+$/, "")}/.well-known/jwks.json`
      : undefined);
  if (!jwksUri) {
    throw new Error("createJwksVerifier requires jwksUri or domain");
  }
  const resolvedJwksUri: string = jwksUri;
  const cacheTtlMs = options.cacheTtlMs ?? 5 * 60 * 1000;
  let cache: JwksCache | null = null;

  async function loadKeys(): Promise<Map<string, Jwk>> {
    if (cache && cache.expiresAt > Date.now()) return cache.keys;
    const response = await fetchImpl(resolvedJwksUri);
    if (!response.ok) {
      throw new Error(`Failed to fetch JWKS: HTTP ${response.status}`);
    }
    const body = (await response.json()) as { keys?: Jwk[] };
    const keys = new Map<string, Jwk>();
    for (const key of body.keys ?? []) {
      if (key.kid) keys.set(key.kid, key);
      if (key.alg && !keys.has(key.alg)) keys.set(key.alg, key);
    }
    cache = { keys, expiresAt: Date.now() + cacheTtlMs };
    return keys;
  }

  return async function verify(token: string): Promise<UserIdentity | null> {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
      const header = JSON.parse(
        new TextDecoder().decode(base64UrlToBytes(headerPart)),
      ) as {
        alg?: string;
        kid?: string;
        typ?: string;
      };
      const payload = JSON.parse(
        new TextDecoder().decode(base64UrlToBytes(payloadPart)),
      ) as Record<string, unknown>;
      if (!header.alg) return null;

      const keys = await loadKeys();
      const jwk = (header.kid ? keys.get(header.kid) : undefined) ?? keys.get(header.alg);
      if (!jwk) return null;

      const signature = base64UrlToBytes(signaturePart);
      const data = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
      const key = await importVerificationKey(jwk, header.alg);
      const valid = await crypto.subtle.verify(
        algorithmFor(header.alg, key),
        key,
        signature as BufferSource,
        data,
      );
      if (!valid) return null;

      const now = Math.floor(Date.now() / 1000);
      const exp = typeof payload.exp === "number" ? payload.exp : undefined;
      const nbf = typeof payload.nbf === "number" ? payload.nbf : undefined;
      if (exp !== undefined && exp <= now) return null;
      if (nbf !== undefined && nbf > now + 60) return null;

      const issuer = typeof payload.iss === "string" ? payload.iss : options.issuer;
      if (!issuer) return null;
      if (options.issuer && payload.iss !== options.issuer) return null;

      if (options.audience) {
        const expected = Array.isArray(options.audience)
          ? options.audience
          : [options.audience];
        const actual = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
        if (
          !actual.some((value) => typeof value === "string" && expected.includes(value))
        ) {
          return null;
        }
      }

      const subject = typeof payload.sub === "string" ? payload.sub : undefined;
      if (!subject) return null;

      return identityFromPayload(payload, issuer);
    } catch {
      return null;
    }
  };
}

/**
 * 把已验签的 JWT payload 映射成 Convex `UserIdentity`。
 *
 * 抽成独立函数是因为本地 deployment 签发器（`DeploymentJwtSigner`）和
 * 外部 JWKS 验签器需要完全一致的 claim 映射，避免两套实现漂移。
 *
 * @param payload 已验签的 payload
 * @param issuerFallback payload 没有 `iss` 时使用的 issuer
 */
export function identityFromPayload(
  payload: Record<string, unknown>,
  issuerFallback?: string,
): UserIdentity | null {
  const issuer = typeof payload.iss === "string" ? payload.iss : issuerFallback;
  if (!issuer) return null;
  const subject = typeof payload.sub === "string" ? payload.sub : undefined;
  if (!subject) return null;

  const customClaims: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(payload)) {
    if (!STANDARD_CLAIMS.has(name)) customClaims[name] = value;
  }

  return {
    subject,
    issuer,
    tokenIdentifier: `${issuer}|${subject}`,
    ...stringClaim(payload, "name", "name"),
    ...stringClaim(payload, "given_name", "givenName"),
    ...stringClaim(payload, "family_name", "familyName"),
    ...stringClaim(payload, "nickname", "nickname"),
    ...stringClaim(payload, "preferred_username", "preferredUsername"),
    ...stringClaim(payload, "profile", "profileUrl"),
    ...stringClaim(payload, "picture", "pictureUrl"),
    ...stringClaim(payload, "email", "email"),
    ...booleanClaim(payload, "email_verified", "emailVerified"),
    ...stringClaim(payload, "gender", "gender"),
    ...stringClaim(payload, "birthdate", "birthday"),
    ...stringClaim(payload, "zoneinfo", "timezone"),
    ...stringClaim(payload, "locale", "language"),
    ...stringClaim(payload, "phone_number", "phoneNumber"),
    ...booleanClaim(payload, "phone_number_verified", "phoneNumberVerified"),
    ...stringClaim(payload, "address", "address"),
    ...stringClaim(payload, "updated_at", "updatedAt"),
    ...(Object.keys(customClaims).length > 0 ? { customClaims } : {}),
  };
}

function stringClaim(
  payload: Record<string, unknown>,
  claim: string,
  field: keyof UserIdentity,
): Partial<UserIdentity> {
  const value = payload[claim];
  return typeof value === "string" ? { [field]: value } : {};
}

function booleanClaim(
  payload: Record<string, unknown>,
  claim: string,
  field: keyof UserIdentity,
): Partial<UserIdentity> {
  const value = payload[claim];
  return typeof value === "boolean" ? { [field]: value } : {};
}

function base64UrlToBytes(value: string): Uint8Array {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function importVerificationKey(jwk: Jwk, alg: string): Promise<CryptoKey> {
  if (alg === "RS256" || alg === "RS384" || alg === "RS512") {
    const hash = alg === "RS256" ? "SHA-256" : alg === "RS384" ? "SHA-384" : "SHA-512";
    return crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash },
      false,
      ["verify"],
    );
  }
  if (alg === "ES256" || alg === "ES384" || alg === "ES512") {
    const namedCurve = alg === "ES256" ? "P-256" : alg === "ES384" ? "P-384" : "P-521";
    return crypto.subtle.importKey(
      "jwk",
      { ...jwk, crv: jwk.crv ?? namedCurve },
      { name: "ECDSA", namedCurve },
      false,
      ["verify"],
    );
  }
  if (alg === "EdDSA") {
    return crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
  }
  throw new Error(`Unsupported JWT algorithm: ${alg}`);
}

function algorithmFor(
  alg: string,
  _key: CryptoKey,
): AlgorithmIdentifier | RsaPssParams | EcdsaParams {
  if (alg === "ES256" || alg === "ES384" || alg === "ES512") {
    const hash = alg === "ES256" ? "SHA-256" : alg === "ES384" ? "SHA-384" : "SHA-512";
    return { name: "ECDSA", hash };
  }
  if (alg.startsWith("RS")) return { name: "RSASSA-PKCS1-v1_5" };
  return { name: "Ed25519" };
}
