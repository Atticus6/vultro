/**
 * ============================================================================
 * JWT identity (ctx.auth)
 * ============================================================================
 *
 * Convex's `ctx.auth.getUserIdentity()` returns a JWT identity that has been
 * signature-verified. Previously Vultro only supported test injection; this adds real JWT
 * verification:
 *
 * - Supports RS256 / RS384 / RS512, ES256 / ES384 / ES512, and EdDSA;
 * - JWKS is fetched from `<domain>/.well-known/jwks.json` and cached;
 * - Validates `exp` / `nbf` / `iss` / `aud`, and, following Convex's UserIdentity shape,
 *   maps `subject` / `issuer` / `tokenIdentifier` / `email` and other fields;
 * - On failure returns `null`, leaving it to the HTTP / WebSocket layer to return 401 or
 *   an AuthError.
 *
 * Core principle: **never treat an unverified JWT as identity**. With no verifier
 * configured, `getUserIdentity()` still returns null instead of trusting the
 * Authorization header.
 */

/** Identity structure aligned with Convex `UserIdentity`. */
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

/** Validates the Bearer token; returns null if invalid. */
export type TokenVerifier = (token: string) => Promise<UserIdentity | null>;

export interface JwksVerifierOptions {
  /** JWKS URL; or pass issuer/domain and it builds `/.well-known/jwks.json`. */
  jwksUri?: string;
  /** Base URL of the issuer, e.g. `https://example.clerk.accounts.dev`. */
  domain?: string;
  /** The `iss` value that must match. */
  issuer?: string;
  /** The required `aud` (string or array) to match. */
  audience?: string | string[];
  /** JWKS cache duration, 5 minutes by default. */
  cacheTtlMs?: number;
  /** Tests the injected fetch. */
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
 * Create a JWKS-based JWT verifier.
 *
 * No network request is made up front; the JWKS is fetched on the first token
 * verification and cached per `cacheTtlMs`. After a key rotation, allow up to one cache
 * period.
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
 * Maps a verified JWT payload to a Convex `UserIdentity`.
 *
 * This is a standalone function because the local deployment signer
 * (`DeploymentJwtSigner`) and external JWKS verifier need exactly the same claim mapping
 * to avoid drift between the two implementations.
 *
 * @param payload The verified payload
 * @param issuerFallback The issuer to use when the payload has no `iss`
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
