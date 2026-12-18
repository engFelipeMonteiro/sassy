import { readJson } from "@/libs/server/http";
import {
  applySecurityHeaders,
  buildCspHeader,
  isCsrfExemptPath,
  verifyCsrfOrigin,
} from "@/libs/server/securityHeaders";

describe("CSRF, readJson Content-Type, and CSP (SEC-HTTP-02 / SEC-HTTP-03)", () => {
  it("exempts only webhook and cron API paths from CSRF checks", () => {
    expect(isCsrfExemptPath("/api/v1/payments/webhooks")).toBe(true);
    expect(isCsrfExemptPath("/api/v1/payments/webhooks/stripe")).toBe(true);
    expect(isCsrfExemptPath("/api/v1/payments/webhooks/asaas")).toBe(true);
    expect(isCsrfExemptPath("/api/v1/cron/reconcile-billing")).toBe(true);
    expect(isCsrfExemptPath("/api/v1/payments/checkout")).toBe(false);
    expect(isCsrfExemptPath("/api/v1/auth/new-password")).toBe(false);
  });

  it("blocks mutating /api requests missing Origin and Referer or from foreign Origin", () => {
    expect(
      verifyCsrfOrigin({
        method: "POST",
        pathname: "/api/v1/payments/checkout",
        originHeader: null,
        refererHeader: null,
        expectedProjectUrl: "https://app.example.com",
        fallbackRequestUrl: "https://app.example.com/api/v1/payments/checkout",
      })
    ).toEqual({ ok: false, reason: "Missing Origin and Referer headers" });

    expect(
      verifyCsrfOrigin({
        method: "POST",
        pathname: "/api/v1/payments/checkout",
        originHeader: "https://evil.example.com",
        refererHeader: null,
        expectedProjectUrl: "https://app.example.com",
        fallbackRequestUrl: "https://app.example.com/api/v1/payments/checkout",
      })
    ).toEqual({ ok: false, reason: "Cross-origin request blocked" });

    expect(
      verifyCsrfOrigin({
        method: "POST",
        pathname: "/api/v1/payments/checkout",
        originHeader: null,
        refererHeader: "https://app.example.com/dashboard/subscription",
        expectedProjectUrl: "https://app.example.com",
        fallbackRequestUrl: "https://app.example.com/api/v1/payments/checkout",
      })
    ).toEqual({ ok: true });

    expect(
      verifyCsrfOrigin({
        method: "POST",
        pathname: "/api/v1/payments/webhooks",
        originHeader: null,
        refererHeader: null,
        expectedProjectUrl: "https://app.example.com",
        fallbackRequestUrl: "https://app.example.com/api/v1/payments/webhooks",
      })
    ).toEqual({ ok: true });
  });

  it("applies report-only vs enforce CSP modes while always enforcing frame-ancestors none", () => {
    const reportHeaders = new Headers();
    applySecurityHeaders(reportHeaders, {
      nonce: "abc123",
      cspMode: "report-only",
      supabaseUrl: "https://proj.supabase.co",
      isDev: false,
    });
    expect(reportHeaders.get("Content-Security-Policy")).toBe(
      "frame-ancestors 'none'; object-src 'none'; base-uri 'self'"
    );
    expect(reportHeaders.get("Content-Security-Policy-Report-Only")).toContain("'nonce-abc123'");
    expect(reportHeaders.get("Content-Security-Policy-Report-Only")).toContain(
      "https://*.browser-intake-us5-datadoghq.com"
    );
    expect(reportHeaders.get("Strict-Transport-Security")).toContain("max-age=63072000");

    const enforceHeaders = new Headers();
    applySecurityHeaders(enforceHeaders, {
      nonce: "xyz789",
      cspMode: "enforce",
      supabaseUrl: "https://proj.supabase.co",
      isDev: true,
    });
    expect(enforceHeaders.get("Content-Security-Policy")).toBe(
      buildCspHeader({ nonce: "xyz789", supabaseUrl: "https://proj.supabase.co", isDev: true })
    );
    expect(enforceHeaders.get("Content-Security-Policy-Report-Only")).toBeNull();
  });

  it("rejects non-JSON Content-Type with 415 in readJson", async () => {
    const textReq = new Request("https://app.example.com/api/test", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ hello: "world" }),
    });
    await expect(readJson(textReq)).rejects.toMatchObject({ status: 415 });

    const jsonReq = new Request("https://app.example.com/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ hello: "world" }),
    });
    await expect(readJson(jsonReq)).resolves.toEqual({ hello: "world" });
  });
});
