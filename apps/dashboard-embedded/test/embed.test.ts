import { describe, expect, test } from "bun:test";
import {
  DASHBOARD_CREDENTIALS,
  isPageVisible,
  pageFromPath,
  pageHref,
  parseDashboardCredentials,
} from "../src/lib/embed";

describe("embedded dashboard 凭据协议", () => {
  test("解析完整的 dashboard-credentials 消息", () => {
    const credentials = parseDashboardCredentials({
      type: DASHBOARD_CREDENTIALS,
      adminKey: "secret",
      deploymentUrl: "http://localhost:8787",
      deploymentName: "play",
      visiblePages: ["data", "functions"],
    });

    expect(credentials).toEqual({
      adminKey: "secret",
      deploymentUrl: "http://localhost:8787",
      deploymentName: "play",
      visiblePages: ["data", "functions"],
    });
  });

  test("忽略非凭据消息与缺失字段", () => {
    expect(parseDashboardCredentials({ type: "other-message" })).toBeNull();
    expect(parseDashboardCredentials(null)).toBeNull();
    expect(parseDashboardCredentials("dashboard-credentials")).toBeNull();

    expect(parseDashboardCredentials({ type: DASHBOARD_CREDENTIALS })).toEqual({});
    expect(
      parseDashboardCredentials({
        type: DASHBOARD_CREDENTIALS,
        adminKey: 42,
        deploymentUrl: "",
        visiblePages: ["data", "unknown-page", 1],
      }),
    ).toEqual({ visiblePages: ["data"] });
  });

  test("visiblePages 为空数组时保留隐藏侧边栏的语义", () => {
    expect(
      parseDashboardCredentials({ type: DASHBOARD_CREDENTIALS, visiblePages: [] }),
    ).toEqual({ visiblePages: [] });
  });

  test("isPageVisible 遵循 Convex 的 visiblePages 约定", () => {
    expect(isPageVisible("data", undefined)).toBe(true);
    expect(isPageVisible("data", [])).toBe(false);
    expect(isPageVisible("data", ["data", "logs"])).toBe(true);
    expect(isPageVisible("logs", ["data"])).toBe(false);
  });

  test("path 与页面 key 的双向映射", () => {
    expect(pageFromPath("/")).toBe("data");
    expect(pageFromPath("/data")).toBe("data");
    expect(pageFromPath("/functions/")).toBe("functions");
    expect(pageFromPath("/dashboard/logs")).toBe("logs");
    expect(pageFromPath("/unknown")).toBe("data");
    expect(pageHref("settings")).toBe("/settings");
  });
});
