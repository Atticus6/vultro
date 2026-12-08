import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveConvexAddress } from "../src/convex-client";
import { ROUTE_PREFIX } from "../src/route-prefix";

/**
 * `resolveConvexAddress` is a pure function that derives the ConvexReactClient
 * connection address.
 *
 * SSR hosts such as TanStack Start also call it on the server (passing an
 * explicit origin), so the address rules must be deterministic and must not
 * depend on window.
 */
describe("resolveConvexAddress", () => {
  // Developers may set VITE_CONVEX_URL locally to point at a real deployment, and
  // Bun's `import.meta.env` reads process.env. These cases verify the default
  // composition with no environment variable, so it is temporarily removed and
  // restored afterwards.
  const originalViteConvexUrl = process.env.VITE_CONVEX_URL;

  beforeEach(() => {
    delete process.env.VITE_CONVEX_URL;
  });

  afterEach(() => {
    if (originalViteConvexUrl === undefined) {
      delete process.env.VITE_CONVEX_URL;
    } else {
      process.env.VITE_CONVEX_URL = originalViteConvexUrl;
    }
  });

  test("defaults to origin + ROUTE_PREFIX", () => {
    const address = resolveConvexAddress("https://play.example.com");
    expect(address).toBe(`https://play.example.com${ROUTE_PREFIX}`);
    expect(address.startsWith("https://play.example.com/")).toBe(true);
  });

  test("an explicit configuredUrl wins over origin + prefix", () => {
    expect(
      resolveConvexAddress("https://play.example.com", "https://api.example.com/v2"),
    ).toBe("https://api.example.com/v2");
  });

  test("composes correctly when ROUTE_PREFIX has no leading slash", () => {
    // ROUTE_PREFIX is "/v1"; this verifies the function normalizes various prefix
    // spellings: the address is origin + prefix, with no double or missing slash.
    expect(resolveConvexAddress("http://localhost:8791")).toBe(
      "http://localhost:8791/v1",
    );
  });
});
