import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation } from "../src/index.ts";
import {
  deliverIntegrationBatch,
  type IntegrationLogEvent,
} from "../src/integration-delivery.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) =>
        ctx.db.insert("notes", { text: args.text }),
    }),
  },
};

describe("Integrations log delivery", () => {
  test("a configured webhook really receives a POST with function execution logs", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      integrationFetch: async (input, init) => {
        requests.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response("ok");
      },
    });
    try {
      await runtime.project.setIntegration({
        kind: "webhook",
        config: {
          url: "https://hooks.example.test/convex",
          format: "json",
        },
      });
      await runtime.runMutation("notes:add", { text: "hello" });
      await runtime.flushIntegrationLogs();
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe("https://hooks.example.test/convex");
      expect(requests[0]!.body).toEqual([
        expect.objectContaining({
          topic: "function_execution",
          function: { path: "notes:add", type: "mutation" },
          status: "success",
        }),
      ]);
    } finally {
      db.close();
    }
  });

  test("Axiom / Datadog / Sentry build the matching provider request", async () => {
    const requests: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response("ok");
    };
    const events: IntegrationLogEvent[] = [
      {
        id: 1,
        at: Date.now(),
        path: "notes:add",
        kind: "mutation",
        status: "error",
        durationMs: 3,
        error: "boom",
        logLines: [],
      },
    ];
    await deliverIntegrationBatch(
      [
        {
          kind: "axiom",
          name: "Axiom",
          endpoint: "",
          apiKey: "",
          configuredAt: 1,
          config: {
            ingestUrl: "https://api.axiom.co",
            datasetName: "convex",
            apiKey: "ax-key",
          },
        },
        {
          kind: "datadog",
          name: "Datadog",
          endpoint: "",
          apiKey: "",
          configuredAt: 1,
          config: {
            siteLocation: "EU",
            ddApiKey: "dd-key",
            service: "my-app",
          },
        },
        {
          kind: "sentry",
          name: "Sentry",
          endpoint: "",
          apiKey: "",
          configuredAt: 1,
          config: {
            dsn: "https://public@example.sentry.io/42",
            tags: '{"env":"test"}',
          },
        },
      ],
      events,
      fetchImpl,
      "http://localhost:8787/v1",
    );
    expect(requests).toEqual(
      expect.arrayContaining([
        "https://api.axiom.co/v1/datasets/convex/ingest",
        expect.stringContaining("https://http-intake.logs.datadoghq.eu/api/v2/logs"),
        "https://example.sentry.io/api/42/store/?sentry_key=public",
      ]),
    );
  });

  test("a configured integration can be deleted", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await runtime.project.setIntegration({
        kind: "webhook",
        config: { url: "https://hooks.example.test/convex" },
      });
      expect(runtime.project.listIntegrations()).toHaveLength(1);
      await runtime.project.removeIntegration("webhook");
      expect(runtime.project.listIntegrations()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("no request is made when no integration is configured", async () => {
    let calls = 0;
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      integrationFetch: async () => {
        calls += 1;
        return new Response("ok");
      },
    });
    try {
      await runtime.runMutation("notes:add", { text: "hello" });
      await runtime.flushIntegrationLogs();
      expect(calls).toBe(0);
    } finally {
      db.close();
    }
  });
});
