import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  componentsManifestPath,
  createTestBackend,
  loadComponentsFromManifest,
  type TestBackend,
} from "@vultro/test";
import * as auth from "../convex/auth";
import * as currentUser from "../convex/currentUser";
import schema from "../convex/schema";
import * as users from "../convex/users";

/**
 * Integration tests for the official `@convex-dev/auth` (v2).
 *
 * The real component modules are used (the codegen'd `components.ts`); component
 * internals are never mocked:
 * - `auth` manages sessions and access tokens;
 * - `authPassword` does Argon2id hashing / verification (with a rate-limiter);
 * - `authUsername` keeps the username-to-user-id mapping.
 *
 * Access tokens are signed by Vultro's `ctx.auth.signJwt()`, so the tests go
 * through real signature verification via `runtime.authenticate()` and then
 * inject the identity to run protected queries.
 */

// The Convex Auth component reads process.env.CONVEX_CLOUD_URL directly and the
// test backend generates no entry, so it is set explicitly here (matching
// createTestBackend's default cloudUrl).
process.env.CONVEX_CLOUD_URL = "http://localhost";

const PASSWORD = "correct horse battery staple";

async function setup(): Promise<TestBackend> {
  const runtimeComponents = await loadComponentsFromManifest(
    join(import.meta.dir, "../convex"),
  );
  return createTestBackend({
    modules: {
      "schema.ts": schema,
      "auth.ts": auth,
      "users.ts": users,
      "currentUser.ts": currentUser,
    },
    components: {
      auth: runtimeComponents.auth,
      authPassword: runtimeComponents.authPassword,
      authUsername: runtimeComponents.authUsername,
    } as never,
  });
}

type SignInResult = {
  status: "complete" | "error";
  tokens?: { accessToken: string; refreshToken: string; userId: string };
  userError?: { error: string; minimumLength?: number };
};

async function signUp(
  t: TestBackend,
  username: string,
  password = PASSWORD,
): Promise<SignInResult> {
  return await t.mutation<SignInResult>("auth:signUpWithUsernamePassword", {
    username,
    password,
  });
}

async function signIn(
  t: TestBackend,
  username: string,
  password = PASSWORD,
): Promise<SignInResult> {
  return await t.mutation<SignInResult>("auth:signInWithUsernamePassword", {
    username,
    password,
  });
}

/** Sign up and return a usable identity view. */
async function signUpAndAuthenticate(
  t: TestBackend,
  username: string,
): Promise<{ tokens: NonNullable<SignInResult["tokens"]>; withIdentity: TestBackend }> {
  const result = await signUp(t, username);
  expect(result.status).toBe("complete");
  const tokens = result.tokens!;
  const identity = await t.runtime.authenticate(tokens.accessToken);
  expect(identity).not.toBeNull();
  return { tokens, withIdentity: t.withIdentity(identity! as any) };
}

afterEach(() => {
  // Each test closes its own backend; this is only a safety net against a leaked
  // in-memory database on a throw path.
});

describe("Convex Auth: username + password", () => {
  test("sign up issues a verifiable access token and creates the users row", async () => {
    const t = await setup();
    try {
      const { tokens, withIdentity } = await signUpAndAuthenticate(t, "alice");

      expect(tokens.userId).toBeString();
      expect(tokens.refreshToken).toBeString();

      // currentUser resolves through session -> userId -> the username component.
      const current = await withIdentity.query<{
        id: string;
        username: string;
      } | null>("currentUser:loggedInUser");
      expect(current).toEqual({ id: tokens.userId, username: "alice" });

      // The user row really exists and the password is never stored in plain text.
      const user = await t.run(async (ctx) => ctx.db.get("users", tokens.userId));
      expect(user).not.toBeNull();

      const rows = t.db
        .query<{ data: string }, []>("SELECT data FROM _vultro_documents")
        .all();
      const stored = rows.map((row) => row.data).join("\n");
      expect(stored).not.toContain(PASSWORD);
      expect(stored).toContain("$argon2id$");
    } finally {
      await t.close();
    }
  });

  test("a signed-out user cannot see currentUser", async () => {
    const t = await setup();
    try {
      expect(await t.query("currentUser:loggedInUser")).toBeNull();
      expect(await t.query("auth:isAuthenticated")).toBe(false);
    } finally {
      await t.close();
    }
  });

  test("signing up with a taken username returns USERNAME_TAKEN", async () => {
    const t = await setup();
    try {
      await signUp(t, "bob");
      const second = await signUp(t, "bob");
      expect(second.status).toBe("error");
      expect(second.userError?.error).toBe("USERNAME_TAKEN");
    } finally {
      await t.close();
    }
  });

  test("a short password returns PASSWORD_TOO_SHORT with the minimum length", async () => {
    const t = await setup();
    try {
      const result = await signUp(t, "shorty", "123456789");
      expect(result.status).toBe("error");
      expect(result.userError?.error).toBe("PASSWORD_TOO_SHORT");
      expect(result.userError?.minimumLength).toBe(10);
    } finally {
      await t.close();
    }
  });

  test("the right password signs in; a wrong password and an unknown user return their errors", async () => {
    const t = await setup();
    try {
      await signUp(t, "carol");

      const ok = await signIn(t, "carol");
      expect(ok.status).toBe("complete");
      expect(ok.tokens?.userId).toBeString();

      const wrongPassword = await signIn(t, "carol", "not the right password");
      expect(wrongPassword.status).toBe("error");
      expect(wrongPassword.userError?.error).toBe("INVALID_CREDENTIALS");

      const unknown = await signIn(t, "nobody");
      expect(unknown.status).toBe("error");
      expect(unknown.userError?.error).toBe("USER_NOT_FOUND");
    } finally {
      await t.close();
    }
  });

  test("isAuthenticated depends on the session: it turns false right after sign-out", async () => {
    const t = await setup();
    try {
      const { tokens, withIdentity } = await signUpAndAuthenticate(t, "dave");
      expect(await withIdentity.query("auth:isAuthenticated")).toBe(true);

      await t.mutation("auth:signOut", { refreshToken: tokens.refreshToken });

      // The access token still verifies in the runtime, but the session is gone, so
      // isAuthenticated / currentUser re-read the session and return empty.
      expect(await withIdentity.query("auth:isAuthenticated")).toBe(false);
      expect(await withIdentity.query("currentUser:loggedInUser")).toBeNull();
    } finally {
      await t.close();
    }
  });

  test("refreshSession rotates the refresh token and returns noSession for unknown tokens", async () => {
    const t = await setup();
    try {
      const { tokens } = await signUpAndAuthenticate(t, "erin");

      const rotated = await t.mutation<{
        kind: "rotated" | "noSession";
        tokens?: { accessToken: string; refreshToken: string; userId: string };
      }>("auth:refreshSession", { refreshToken: tokens.refreshToken });

      expect(rotated.kind).toBe("rotated");
      expect(rotated.tokens?.refreshToken).not.toBe(tokens.refreshToken);
      expect(rotated.tokens?.userId).toBe(tokens.userId);

      // The new access token verifies as well.
      const identity = await t.runtime.authenticate(rotated.tokens!.accessToken);
      expect(identity).not.toBeNull();
      expect(await t.withIdentity(identity! as any).query("auth:isAuthenticated")).toBe(
        true,
      );

      const unknown = await t.mutation<{ kind: string }>("auth:refreshSession", {
        refreshToken: "not-a-real-token",
      });
      expect(unknown.kind).toBe("noSession");
    } finally {
      await t.close();
    }
  });

  test("a forged identity (nonexistent session) cannot pass protected queries", async () => {
    const t = await setup();
    try {
      // Inject a test identity directly, bypassing the signature; getAuthUserId
      // looks up the session and must return null instead of trusting the subject.
      const forged = t.withIdentity({
        subject: "0sessiondoesnotexist",
        issuer: "http://localhost/components/auth",
      });
      expect(await forged.query("currentUser:loggedInUser")).toBeNull();
      expect(await forged.query("auth:isAuthenticated")).toBe(false);
    } finally {
      await t.close();
    }
  });

  test("JWKS exposes only the ES256 public key, with no private fields", async () => {
    const t = await setup();
    try {
      const jwks = await t.runtime.deploymentJwks();
      expect(jwks.keys).toHaveLength(1);
      const key = jwks.keys[0] as JsonWebKey & { kid?: string; alg?: string };
      expect(key.kty).toBe("EC");
      expect(key.crv).toBe("P-256");
      expect(key.alg).toBe("ES256");
      expect(key.kid).toBeString();
      expect((key as { d?: string }).d).toBeUndefined();
      expect(key.x).toBeString();
      expect(key.y).toBeString();
    } finally {
      await t.close();
    }
  });
});
