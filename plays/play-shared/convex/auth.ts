import { setupConvexAuth } from "@convex-dev/auth/server";
import { setupUsernamePassword } from "@convex-dev/auth/methods/username-password/server";
import { components, internal } from "./_generated/api";

/**
 * ============================================================================
 * Convex Auth (username + password)
 * ============================================================================
 *
 * The official `@convex-dev/auth` components are all mounted in
 * `convex.config.ts`:
 *
 * - `auth`: sessions / refresh tokens, issues access tokens;
 * - `authPassword`: Argon2id password hashing and verification (it also mounts a
 *   rate-limiter internally);
 * - `authUsername`: the unique username -> app user id mapping.
 *
 * This file only exposes the public functions a client needs:
 *
 * - `signOut` / `refreshSession` / `isAuthenticated`: used by
 *   `ConvexAuthProvider` to track the sign-in state;
 * - `signUpWithUsernamePassword` / `signInWithUsernamePassword`: sign up and sign in;
 * - `changePassword`: change the password while signed in (the example UI does
 *   not use it yet, but it stays exported for a future settings page).
 *
 * Access tokens are signed with the deployment's own key (`ctx.auth.signJwt()`);
 * the public key lives at `<deploymentUrl>/.well-known/jwks.json`, so clients
 * need no external auth service or key configuration.
 */
const auth = setupConvexAuth({ component: components.auth });

export const { signOut, refreshSession, isAuthenticated } = auth;

export const { signUpWithUsernamePassword, signInWithUsernamePassword, changePassword } =
  setupUsernamePassword(auth, {
    component: components.authPassword,
    usernameComponent: components.authUsername,
  }).attachUserCallbacks({
    // Create the `users` row the first time an account signs in; the returned id
    // must belong to the `users` table.
    createUser: internal.users.createUser,
  });
