/**
 * ============================================================================
 * Deployment JWT（ctx.auth.signJwt）
 * ============================================================================
 *
 * Convex 的 `ctx.auth.signJwt()` 让后端（尤其是 components）用 deployment
 * 自己的密钥签发短期访问令牌。Convex Auth v2 完全依赖这个能力：
 *
 * - core 组件在 sign-in mutation 里调用 `ctx.auth.signJwt()`；
 * - 令牌的 `iss` 是 deployment（或组件路径），`aud` 由调用方决定；
 * - 公钥通过 `/.well-known/jwks.json` 暴露，客户端 / 其他实例据此验签。
 *
 * Vultro 自托管没有 Convex Cloud 的密钥托管服务，因此这里实现一个等价的
 * ES256 签发器：
 *
 * - 默认在 Runtime 启动时用 WebCrypto 生成 P-256 密钥对（只存在内存）；
 * - 可以通过 `VULTRO_JWT_PRIVATE_KEY`（JWK JSON）注入固定密钥，让多实例 /
 *   重启后的 access token 仍然有效；
 * - 只导出公钥 JWK，私钥永远不离开进程。
 *
 * 为什么默认不持久化：Convex 的 access token TTL 很短（默认 1 分钟），
 * 客户端会用 refresh token 续期；进程重启后旧 access token 失效只会触发
 * 一次刷新。需要跨实例共享时再显式注入固定密钥即可。
 */

/** JWT payload；只要求对象，具体 claim 由调用方决定。 */
export type JwtClaims = Record<string, unknown>;

/** 签名选项。 */
export interface SignJwtOptions {
  /** 自定义 claim（不能覆盖 `iss` / `iat` / `exp` / `nbf`）。 */
  claims: JwtClaims;
  /** 有效期（秒）；Convex 限制最多 1 小时。 */
  expiresInSeconds: number;
  /** 签发者（deployment 或组件 URL）。 */
  issuer: string;
}

/** JWKS 文档形状。 */
export interface JwksDocument {
  keys: JsonWebKey[];
}

/** 带 Convex / JWKS 常用元数据的公钥。 */
export interface PublicJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

/** 验签成功后的 payload。 */
export interface VerifiedJwt {
  payload: JwtClaims;
}

const ALGORITHM = "ES256";
const KID = "vultro-deployment";
/** Convex 对 `expiresInSeconds` 的上限。 */
const MAX_TTL_SECONDS = 60 * 60;

/** 把字节编码成 base64url（无 padding）。 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 解码 base64url；非法字符会让 atob 抛错，由调用方捕获。 */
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

/** 编码 JSON 为 base64url。 */
function encodeSegment(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

/** 解码 base64url JSON 对象。 */
function decodeSegment(segment: string): Record<string, unknown> {
  const value = JSON.parse(new TextDecoder().decode(base64UrlDecode(segment)));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("JWT segment is not an object");
  }
  return value as Record<string, unknown>;
}

/**
 * 判断一个 JWK 是否包含私钥（`d` 字段）。
 *
 * 注入私钥时我们同时需要公钥用于验签；`importKey` 一次只能拿到一侧，
 * 所以私钥 JWK 要拆成两份分别导入。
 */
function publicJwkOf(jwk: JsonWebKey): PublicJwk {
  // 私钥 JWK 的 `key_ops` 是 ["sign"]，直接拿去 import 成 verify key 会
  // 触发 "Invalid keyData"；公钥只保留坐标和元数据。
  const { d: _d, key_ops: _keyOps, ...publicPart } = jwk;
  return { ...publicPart, kid: KID, alg: ALGORITHM, use: "sig" };
}

/**
 * Deployment 级 JWT 签发 / 验签器。
 *
 * 懒加载密钥：第一次 `signJwt` / `jwks` / `verify` 时才生成或导入，
 * 避免每个 Runtime 构造时都做一次 WebCrypto 调用。
 */
export class DeploymentJwtSigner {
  private keyPair?: CryptoKeyPair;
  private publicKey?: CryptoKey;
  private publicJwk?: PublicJwk;
  private initializing?: Promise<void>;

  /**
   * @param privateKeyJwk 可选的固定私钥（JWK）。多实例部署时应通过环境变量
   *   注入同一把密钥；省略时每个进程各自生成临时密钥。
   */
  constructor(private readonly privateKeyJwk?: JsonWebKey) {}

  /** 确保密钥可用；并发调用共享同一个初始化 Promise。 */
  private async ensureKeys(): Promise<void> {
    if (this.keyPair && this.publicKey && this.publicJwk) return;
    if (!this.initializing) {
      this.initializing = (async () => {
        if (this.privateKeyJwk) {
          const privateKey = await crypto.subtle.importKey(
            "jwk",
            this.privateKeyJwk,
            { name: "ECDSA", namedCurve: "P-256" },
            // 注入的 JWK 可能带 ext:false；请求 extractable:true 会被 WebCrypto 拒绝。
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

  /** 签发一个 ES256 JWT。 */
  async signJwt(options: SignJwtOptions): Promise<string> {
    // NaN / Infinity 会让 exp 序列化成 null，导致 token 永不过期。
    if (
      typeof options.expiresInSeconds !== "number" ||
      !Number.isFinite(options.expiresInSeconds) ||
      options.expiresInSeconds <= 0
    ) {
      throw new Error("signJwt: expiresInSeconds must be a positive finite number");
    }
    if (options.expiresInSeconds < 1) {
      // 小于 1 秒会被 Math.floor 截成 0，签发出来的 token 立刻过期。
      throw new Error("signJwt: expiresInSeconds must be at least 1 second");
    }
    if (options.expiresInSeconds > MAX_TTL_SECONDS) {
      // 与 Convex 保持一致：access token 不允许超过 1 小时。
      throw new Error("signJwt: expiresInSeconds cannot exceed 1 hour");
    }
    await this.ensureKeys();
    const now = Math.floor(Date.now() / 1000);
    // 调用方可以提供任意业务 claim，但标准时间 / 签发者字段由这里掌控，
    // 防止组件伪造过期时间或 issuer。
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

  /** 返回公开 JWKS；私钥字段永远不会出现在结果里。 */
  async jwks(): Promise<JwksDocument> {
    await this.ensureKeys();
    return { keys: [{ ...this.publicJwk! }] };
  }

  /**
   * 校验本 deployment 签发的令牌。
   *
   * 只校验签名和 `exp` / `nbf` 时间窗口；issuer / audience 的匹配由
   * 上层（auth.config.ts 的 provider）决定，因为同一个 deployment 会为
   * app 和各个组件签发不同 issuer 的令牌。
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
 * 从环境变量读取固定的 deployment 私钥。
 *
 * 期望值是单个 JWK（JSON 字符串）；解析失败时抛错而不是静默忽略，
 * 否则生产环境会悄悄退回临时密钥，导致所有实例互相验签失败。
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
