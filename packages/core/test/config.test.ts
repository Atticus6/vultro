import { expect, test } from "bun:test";

import { defineConfig } from "../src/config.ts";

test("defineConfig keeps the config object and infers its shape", () => {
  const config = defineConfig({
    runtime: "cloudflare",
    prefix: "/v1",
    cloudflare: { worker: { name: "demo" } },
  });
  expect(config.runtime).toBe("cloudflare");
  expect(config.prefix).toBe("/v1");
  expect(config.cloudflare?.worker?.name).toBe("demo");
});
