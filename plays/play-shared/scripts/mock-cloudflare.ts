/**
 * Local Cloudflare GraphQL Analytics mock.
 *
 * Verifies the Project Usage page's D1 rows / egress / AI Gateway metric mapping
 * in environments without a real Cloudflare token; real deployments should call
 * the Cloudflare API directly.
 */
const server = Bun.serve({
  port: 6793,
  async fetch(request) {
    // Billing endpoint: mimics the JSON returned by a self-hosted billing service.
    // In a real deployment VULTRO_CLOUD_BILLING_URL points at the real service.
    if (request.method === "GET" && new URL(request.url).pathname === "/billing") {
      return Response.json({
        team: "cloud-team",
        project: "cloud-project",
        currency: "USD",
        currentPeriodCents: 4200,
        invoices: [{ id: "inv_001", amountCents: 4200, status: "paid" }],
      });
    }
    const body = (await request.json().catch(() => ({}))) as {
      query?: string;
    };
    const query = body.query ?? "";
    if (query.includes("workersInvocationsAdaptive")) {
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                workersInvocationsAdaptive: [
                  { sum: { requests: 1234, errors: 7, subrequests: 5678 } },
                ],
              },
            ],
          },
        },
      });
    }
    if (query.includes("d1AnalyticsAdaptiveGroups")) {
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                d1AnalyticsAdaptiveGroups: [
                  { sum: { rowsRead: 4096, rowsWritten: 1024 } },
                ],
              },
            ],
          },
        },
      });
    }
    if (query.includes("httpRequestsAdaptiveGroups")) {
      return Response.json({
        data: {
          viewer: {
            zones: [
              {
                httpRequestsAdaptiveGroups: [
                  { sum: { edgeResponseBytes: 2 * 1024 ** 3 } },
                ],
              },
            ],
          },
        },
      });
    }
    if (query.includes("aiGatewayRequestsAdaptiveGroups")) {
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                aiGatewayRequestsAdaptiveGroups: [{ count: 42, sum: { cost: 3.75 } }],
              },
            ],
          },
        },
      });
    }
    return Response.json({ errors: [{ message: "unknown query" }] }, { status: 400 });
  },
});

console.log(`mock Cloudflare GraphQL listening on ${server.url}`);
