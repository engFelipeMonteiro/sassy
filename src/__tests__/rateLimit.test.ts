const mockRpc = jest.fn();

jest.mock("@/libs/supabase/admin", () => ({
  supabaseAdminClient: {
    rpc: (...args: unknown[]) => mockRpc(...args),
  },
}));

import { HttpError } from "@/libs/server/http";
import { enforceRateLimit, extractClientIp, limits } from "@/libs/server/rateLimit";

describe("rateLimit (SEC-HTTP-01 / SEC-HTTP-03)", () => {
  beforeEach(() => {
    mockRpc.mockReset();
  });

  it("extracts IP safely per TRUSTED_PROXY_STRATEGY", () => {
    const spoofedHeaders = new Headers({
      "x-forwarded-for": "1.2.3.4, 5.6.7.8, 9.9.9.9",
      "x-vercel-forwarded-for": "203.0.113.10",
      "cf-connecting-ip": "198.51.100.20",
    });

    expect(extractClientIp(spoofedHeaders, "vercel")).toBe("203.0.113.10");
    expect(extractClientIp(spoofedHeaders, "cloudflare")).toBe("198.51.100.20");
    expect(extractClientIp(spoofedHeaders, "hops:1")).toBe("9.9.9.9");
    expect(extractClientIp(spoofedHeaders, "hops:2")).toBe("5.6.7.8");
    expect(extractClientIp(spoofedHeaders, "hops:4")).toBe("unknown");
    expect(extractClientIp(spoofedHeaders, "none")).toBe("unknown");
  });

  it("throws 429 when rate_limit_hit returns false", async () => {
    mockRpc.mockResolvedValue({ data: false, error: null });

    await expect(
      enforceRateLimit([limits.signinIp("1.2.3.4")])
    ).rejects.toMatchObject({ status: 429 });
  });

  it("fails open by default on DB outage, and fails closed (503) when configured", async () => {
    mockRpc.mockResolvedValue({ data: null, error: new Error("db down") });

    await expect(
      enforceRateLimit([limits.signinIp("1.2.3.4")])
    ).resolves.toBeUndefined();

    await expect(
      enforceRateLimit([limits.billingUser("u1")], { mode: "fail-closed" })
    ).rejects.toBeInstanceOf(HttpError);

    await expect(
      enforceRateLimit([limits.billingUser("u1")], { mode: "fail-closed" })
    ).rejects.toMatchObject({ status: 503 });
  });
});
