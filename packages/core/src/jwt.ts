/**
 * ============================================================================
 * Deployment JWT (ctx.auth.signJwt)
 * ============================================================================
 *
 * Convex's `ctx.auth.signJwt()` lets the backend (especially components) sign short-lived
 * access tokens with the deployment's own key. Convex Auth v2 relies entirely on this
 * capability:
 *
 * - The core component calls `ctx.auth.signJwt()` in the sign-in mutation;
 * - The token's `iss` is the deployment (or component path); `aud` is decided by the
 *   caller;
 * - The public key is exposed at `/.well-known/jwks.json`, letting clients / other
 *   instances verify signatures.
 *
 * Vultro self-hosting has no Convex Cloud key custody service, so we implement an
 * equivalent ES256 signer:
 *
 * - By default, generate a P-256 key pair with WebCrypto at Runtime startup (in memory
 *   only);
 * - A fixed key can be injected via `VULTRO_JWT_PRIVATE_KEY` (JWK JSON) to keep access
 *   tokens valid across multiple instances / restarts;
 * - Only the public JWK is exported; the private key never leaves the process.
 *
 * Why not persist by default: Convex access token TTLs are short (1 minute by default),
 * and clients renew with refresh tokens; after a restart, old access tokens becoming
 * invalid only triggers one refresh. Inject a fixed key explicitly when sharing across
 * instances.
 */

/** JWT payload; must be an object, with specific claims left to the caller. */
export type JwtClaims = Record<string, unknown>;

/** Signing options. */
export interface SignJwtOptions {
  /** Custom claims (cannot override `iss` / `iat` / `exp` / `nbf`). */
  claims: JwtClaims;
  /** Lifetime in seconds; Convex caps it at 1 hour. */
  expiresInSeconds: number;
  /** Issuer (deployment or component URL). */
  issuer: string;
}

/** JWKS document shape. */
export interface JwksDocument {
  keys: JsonWebKey[];
}

/** Public key with the metadata commonly used by Convex / JWKS. */
export interface PublicJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

/** Payload after successful verification. */
export interface VerifiedJwt {
  payload: JwtClaims;
}

const ALGORITHM = "ES256";
const KID = "vultro-deployment";
/** Convex's upper bound for `expiresInSeconds`. */
const MAX_TTL_SECONDS = 60 * 60;

/** Encode bytes as base64url (no padding). */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode base64url; invalid characters make atob throw, which the caller catches. */
function base64UrlDecode(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Encode JSON as base64url. */
function encodeSegment(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

/** Decode a base64url JSON object. */
function decodeSegment(segment: string): Record<string, unknown> {
  const value = JSON.parse(new TextDecoder().decode(base64UrlDecode(segment)));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("JWT segment is not an object");
  }
  return value as Record<string, unknown>;
}

/**
 * Determine whether a JWK contains a private key (the `d` field).
 *
 * When injecting a private key we also need the public key for verification; `importKey`
 * only imports one side at a time, so a private JWK must be split into two imports.
 */
function publicJwkOf(jwk: JsonWebKey): PublicJwk {
  // A private JWK's `key_ops` is ["sign"]; importing it directly as a verify key triggers
  // "Invalid keyData". The public key keeps only the coordinates and metadata.
  const { d: _d, key_ops: _keyOps, ...publicPart } = jwk;
  return { ...publicPart, kid: KID, alg: ALGORITHM, use: "sig" };
}

/**
 * Deployment-level JWT signer / verifier.
 *
 * Lazy key loading: generate or import only on the first `signJwt` / `jwks` / `verify`,
 * avoiding a WebCrypto call on every Runtime construction.
 */
export class DeploymentJwtSigner {
  private keyPair?: CryptoKeyPair;
  private publicKey?: CryptoKey;
  private publicJwk?: PublicJwk;
  private initializing?: Promise<void>;

  /**
   * @param privateKeyJwk Optional fixed private key (JWK). For multi-instance
   * deployments, inject the same key via an environment variable; when omitted, each
   * process generates its own ephemeral key.
   */
  constructor(private readonly privateKeyJwk?: JsonWebKey) {}

  /** Ensure keys are ready; concurrent calls share the same initialization promise. */
  private async ensureKeys(): Promise<void> {
    if (this.keyPair && this.publicKey && this.publicJwk) return;
    if (!this.initializing) {
      this.initializing = (async () => {
        if (this.privateKeyJwk) {
          const privateKey = await crypto.subtle.importKey(
            "jwk",
            this.privateKeyJwk,
            { name: "ECDSA", namedCurve: "P-256" },
            // Injected JWKs may have ext:false; requesting extractable:true is rejected
            // by WebCrypto.
            false,
            ["sign"],
          );
          const publicJwk = publicJwkOf(this.privateKeyJwk);
          const publicKey = await crypto.subtle.importKey(
            "jwk",
            publicJwk,
            { name: "ECDSA", namedCurve: "P-256" },
            false,
            ["verify"],
          );
          this.keyPair = { privateKey, publicKey };
          this.publicKey = publicKey;
          this.publicJwk = publicJwk;
          return;
        }
        const pair = await crypto.subtle.generateKey(
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["sign", "verify"],
        );
        const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
        this.keyPair = pair;
        this.publicKey = pair.publicKey;
        this.publicJwk = { ...exported, kid: KID, alg: ALGORITHM, use: "sig" };
      })();
    }
    await this.initializing;
  }

  /** Sign an ES256 JWT. */
  async signJwt(options: SignJwtOptions): Promise<string> {
    // NaN / Infinity serialize exp to null, making the token never expire.
    if (
      typeof options.expiresInSeconds !== "number" ||
      !Number.isFinite(options.expiresInSeconds) ||
      options.expiresInSeconds <= 0
    ) {
      throw new Error("signJwt: expiresInSeconds must be a positive finite number");
    }
    if (options.expiresInSeconds < 1) {
      // Values below 1 second are floored to 0 by Math.floor, so the issued token expires
      // immediately.
      throw new Error("signJwt: expiresInSeconds must be at least 1 second");
    }
    if (options.expiresInSeconds > MAX_TTL_SECONDS) {
      // Match Convex: access tokens must not exceed 1 hour.
      throw new Error("signJwt: expiresInSeconds cannot exceed 1 hour");
    }
    await this.ensureKeys();
    const now = Math.floor(Date.now() / 1000);
    // Callers can supply arbitrary business claims, but standard time / issuer fields are
    // controlled here, preventing components from forging expiry or issuer.
    const payload: JwtClaims = {
      ...options.claims,
      iss: options.issuer,
      iat: now,
      exp: now + Math.floor(options.expiresInSeconds),
    };
    const header = { alg: ALGORITHM, typ: "JWT", kid: KID };
    const data = `${encodeSegment(header)}.${encodeSegment(payload)}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      this.keyPair!.privateKey,
      new TextEncoder().encode(data),
    );
    return `${data}.${base64UrlEncode(new Uint8Array(signature))}`;
  }

  /** Return the public JWKS; private key fields never appear in the result. */
  async jwks(): Promise<JwksDocument> {
    await this.ensureKeys();
    return { keys: [{ ...this.publicJwk! }] };
  }

  /**
   * Verify a token issued by this deployment.
   *
   * Only the signature and `exp` / `nbf` time window are checked; issuer / audience
   * matching is delegated to the layer above (the provider in auth.config.ts), because
   * one deployment issues tokens with different issuers for the app and each component.
   */
  async verify(token: string): Promise<VerifiedJwt | null> {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
      const header = decodeSegment(headerPart);
      if (header.alg !== ALGORITHM) return null;
      await this.ensureKeys();
      const valid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        this.publicKey!,
        base64UrlDecode(signaturePart) as BufferSource,
        new TextEncoder().encode(`${headerPart}.${payloadPart}`),
      );
      if (!valid) return null;

      const payload = decodeSegment(payloadPart);
      const now = Math.floor(Date.now() / 1000);
      const exp = typeof payload.exp === "number" ? payload.exp : undefined;
      const nbf = typeof payload.nbf === "number" ? payload.nbf : undefined;
      if (exp !== undefined && exp <= now) return null;
      if (nbf !== undefined && nbf > now + 60) return null;
      return { payload };
    } catch {
      return null;
    }
  }
}

/**
 * Read the fixed deployment private key from an environment variable.
 *
 * Expects a single JWK (JSON string); parse failures throw instead of being silently
 * ignored, otherwise production would quietly fall back to ephemeral keys and all
 * instances would fail to verify each other's signatures.
 */
export function readDeploymentPrivateKey(
  value: string | undefined,
): JsonWebKey | undefined {
  if (!value || value.trim() === "") return undefined;
  const parsed = JSON.parse(value) as JsonWebKey;
  if (typeof parsed !== "object" || parsed === null || !("d" in parsed)) {
    throw new Error("VULTRO_JWT_PRIVATE_KEY must be an EC private JWK");
  }
  return parsed;
}
