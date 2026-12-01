import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { createHttpApi, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});
const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => ctx.db.insert("notes", args),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
  },
};

const headers = { "content-type": "application/json" };

describe("自托管 Project / Usage / Custom Domains", () => {
  test("project metadata、usage 与自定义域名 CRUD", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const authHeaders = { ...headers, authorization: "Bearer secret" };

      const project = (await (
        await api(new Request("http://localhost/_dashboard/api/project"))
      ).json()) as { project: { name: string; projectName: string } };
      expect(project.project).toMatchObject({ projectName: "vultro" });

      const updated = (await (
        await api(
          new Request("http://localhost/_dashboard/api/project", {
            method: "PATCH",
            headers: authHeaders,
            body: JSON.stringify({ name: "my-deployment" }),
          }),
        )
      ).json()) as { project: { name: string } };
      expect(updated.project.name).toBe("my-deployment");

      await runtime.runPublicQuery("notes:list", {});
      const usage = (await (
        await api(
          new Request("http://localhost/_dashboard/api/project/usage", {
            headers: authHeaders,
          }),
        )
      ).json()) as {
        usage: { invocations: number };
        current: Record<string, { usage: { current_day: number } }>;
      };
      expect(usage.usage.invocations).toBeGreaterThanOrEqual(1);
      expect(usage.current.functionCalls!.usage.current_day).toBeGreaterThanOrEqual(1);

      const created = (await (
        await api(
          new Request("http://localhost/_dashboard/api/project/domains", {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ domain: "app.example.com" }),
          }),
        )
      ).json()) as { domain: { domain: string; status: string } };
      expect(created.domain).toMatchObject({
        domain: "app.example.com",
        status: "pending",
      });

      const domains = (await (
        await api(
          new Request("http://localhost/_dashboard/api/project/domains", {
            headers: authHeaders,
          }),
        )
      ).json()) as { domains: Array<{ domain: string }> };
      expect(domains.domains).toEqual([
        expect.objectContaining({ domain: "app.example.com" }),
      ]);

      await api(
        new Request(
          "http://localhost/_dashboard/api/project/domains/app.example.com/delete",
          { method: "POST", headers: authHeaders, body: "{}" },
        ),
      );
      expect(runtime.project.listDomains()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("自定义域名验证 / 绑定", () => {
  test("未配置 Cloudflare token 时返回 TXT 校验步骤", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      const domain = await runtime.project.addDomain("verify.example.com");
      const result = await runtime.project.verifyDomain(domain.domain);
      expect(result.ok).toBe(false);
      expect(result.domain.status).toBe("pending");
      expect(result.required?.dns).toEqual({
        type: "TXT",
        name: "_vultro-verification.verify.example.com",
        value: domain.verificationToken,
      });
      expect(result.required?.apiTokenEnv).toBe("VULTRO_CLOUDFLARE_API_TOKEN");
    } finally {
      db.close();
    }
  });

  test("配置 token 后校验 TXT 并调用 Workers Custom Domains API", async () => {
    const calls: string[] = [];
    let token = "";
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/dns_records")) {
        return Response.json({ success: true, result: [{ content: token }] });
      }
      if (url.includes("/workers/domains")) {
        return Response.json({ success: true, result: {} });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;

    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      cloudflare: {
        apiToken: "cf-token",
        accountId: "account",
        zoneId: "zone",
        workerName: "play",
        fetchImpl: fakeFetch,
      },
    });
    try {
      const domain = await runtime.project.addDomain("app.example.com");
      token = domain.verificationToken;
      const result = await runtime.project.verifyDomain(domain.domain);
      expect(result.ok).toBe(true);
      expect(result.domain.status).toBe("active");
      expect(result.domain.verifiedAt).toBeGreaterThan(0);
      expect(calls.some((call) => call.includes("/dns_records"))).toBe(true);
      expect(calls.some((call) => call.includes("/workers/domains"))).toBe(true);
      expect(runtime.project.listDomains()[0]).toMatchObject({
        domain: "app.example.com",
        status: "active",
      });
    } finally {
      db.close();
    }
  });
});

describe("Cloudflare 真实 usage 指标", () => {
  test("未配置 token 时返回配置说明", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      const usage = await runtime.project.fetchCloudUsage();
      expect(usage).toMatchObject({
        configured: false,
        source: "unavailable",
        required: {
          apiTokenEnv: "VULTRO_CLOUDFLARE_API_TOKEN",
          accountIdEnv: "VULTRO_CLOUDFLARE_ACCOUNT_ID",
        },
      });
    } finally {
      db.close();
    }
  });

  test("配置 token 后调用 GraphQL Analytics 汇总真实请求指标", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                workersInvocationsAdaptive: [
                  { sum: { requests: 120, errors: 2, subrequests: 300 } },
                  { sum: { requests: 30, errors: 1, subrequests: 40 } },
                ],
              },
            ],
          },
        },
      });
    }) as unknown as typeof fetch;
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      cloudflare: {
        apiToken: "cf-token",
        accountId: "account",
        workerName: "play",
        fetchImpl: fakeFetch,
      },
    });
    try {
      const usage = await runtime.project.fetchCloudUsage();
      expect(usage).toMatchObject({
        configured: true,
        source: "cloudflare",
        metrics: { requests: 150, errors: 3, subrequests: 340, periodDays: 30 },
      });
      expect(calls[0]).toContain("api.cloudflare.com/client/v4/graphql");
    } finally {
      db.close();
    }
  });
});

describe("云团队 / 账单数据", () => {
  test("未配置 billing endpoint 时返回本地 team + required", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      const account = await runtime.project.fetchCloudAccount();
      expect(account).toMatchObject({
        configured: false,
        team: { name: "self-hosted", source: "local" },
        project: { name: "vultro", source: "local" },
        billing: null,
        required: {
          billingUrlEnv: "VULTRO_CLOUD_BILLING_URL",
          billingTokenEnv: "VULTRO_CLOUD_BILLING_TOKEN",
        },
      });
    } finally {
      db.close();
    }
  });

  test("配置 billing endpoint 后读取云账单 JSON", async () => {
    const fakeFetch = (async () =>
      Response.json({ amount: 42, currency: "USD" })) as unknown as typeof fetch;
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      cloudAccount: {
        teamName: "cloud-team",
        projectName: "cloud-project",
        billingUrl: "https://billing.example.com/vultro",
        apiToken: "token",
        fetchImpl: fakeFetch,
      },
    });
    try {
      const account = await runtime.project.fetchCloudAccount();
      expect(account).toMatchObject({
        configured: true,
        team: { name: "cloud-team", source: "cloud" },
        project: { name: "cloud-project", source: "cloud" },
        billing: { amount: 42, currency: "USD" },
      });
    } finally {
      db.close();
    }
  });
});

describe("Cloudflare 扩展 usage 指标", () => {
  test("D1 rows / egress bytes / AI Gateway requests + cost", async () => {
    const queries: string[] = [];
    const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query: string;
      };
      queries.push(body.query);
      if (body.query.includes("workersInvocationsAdaptive")) {
        return Response.json({
          data: {
            viewer: {
              accounts: [
                { workersInvocationsAdaptive: [{ sum: { requests: 10, errors: 1, subrequests: 2 } }] },
              ],
            },
          },
        });
      }
      if (body.query.includes("d1AnalyticsAdaptiveGroups")) {
        return Response.json({
          data: {
            viewer: {
              accounts: [
                { d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 100, rowsWritten: 20 } }] },
              ],
            },
          },
        });
      }
      if (body.query.includes("httpRequestsAdaptiveGroups")) {
        return Response.json({
          data: {
            viewer: {
              zones: [
                { httpRequestsAdaptiveGroups: [{ sum: { edgeResponseBytes: 1024 ** 3 } }] },
              ],
            },
          },
        });
      }
      if (body.query.includes("aiGatewayRequestsAdaptiveGroups")) {
        return Response.json({
          data: {
            viewer: {
              accounts: [
                {
                aiGatewayRequestsAdaptiveGroups: [
                  { count: 7, sum: { cost: 0.42 } },
                ],
              },
              ],
            },
          },
        });
      }
      throw new Error("unexpected query");
    }) as unknown as typeof fetch;

    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      cloudflare: {
        apiToken: "token",
        accountId: "account",
        zoneId: "zone",
        databaseId: "db",
        aiGatewayId: "gateway",
        workerName: "play",
        fetchImpl: fakeFetch,
      },
    });
    try {
      const usage = await runtime.project.fetchCloudUsage();
      expect(usage.catalog).toMatchObject({
        functionCalls: { value: 10, source: "cloudflare" },
        databaseIoGb: { value: 120, source: "cloudflare", unit: "rows" },
        dataEgressGb: { value: 1, source: "cloudflare", unit: "GB" },
        aiGatewayRequests: { value: 7, source: "cloudflare", unit: "requests" },
        aiGatewayCostDollars: { value: 0.42, source: "cloudflare", unit: "USD" },
      });
      expect(usage.unsupported?.map((entry) => entry.metric)).not.toContain(
        "databaseIoGb",
      );
      expect(usage.unsupported?.map((entry) => entry.metric)).not.toContain(
        "dataEgressGb",
      );
      expect(usage.unsupported?.map((entry) => entry.metric)).not.toContain(
        "aiGatewayCostDollars",
      );
      // 防止回归：AI Gateway 必须按 gateway 过滤并同时取 requests + cost。
      const aiQuery = queries.find((query) =>
        query.includes("aiGatewayRequestsAdaptiveGroups"),
      );
      expect(aiQuery).toContain("count");
      expect(aiQuery).toContain("sum { cost }");
      expect(aiQuery).toContain("gateway: $gateway");
      // D1 analytics 的日期字段是 Date，而不是 Time。
      const d1Query = queries.find((query) =>
        query.includes("d1AnalyticsAdaptiveGroups"),
      );
      expect(d1Query).toContain("$start: Date!");
      expect(d1Query).toContain("date_geq: $start");
    } finally {
      db.close();
    }
  });
});
