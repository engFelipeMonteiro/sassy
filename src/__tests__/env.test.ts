import { getServerEnv, parseServerEnv, resetServerEnvCache } from "@/libs/server/env";

const baseEnv = {
  NODE_ENV: "test",
  NEXT_PUBLIC_PROJECT_URL: "https://app.example.com",
  NEXT_PUBLIC_SUPABASE_URL: "https://proj.supabase.co",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_123",
  SUPABASE_SECRET_KEY: "sb_secret_456",
};

describe("server env schema (OPS-ENV-01 / OPS-ENV-02)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    resetServerEnvCache();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("validates Stripe configuration with defaults for CSP_MODE and TRUSTED_PROXY_STRATEGY", () => {
    const parsed = parseServerEnv({
      ...baseEnv,
      BILLING_PROVIDER: "stripe",
      STRIPE_SECRET_KEY: "sk_test_123",
      STRIPE_WEBHOOK_SECRET: "whsec_123",
    });

    expect(parsed.BILLING_PROVIDER).toBe("stripe");
    expect(parsed.CSP_MODE).toBe("report-only");
    expect(parsed.TRUSTED_PROXY_STRATEGY).toBe("vercel");
  });

  it("requires STRIPE_WEBHOOK_SECRET when BILLING_PROVIDER=stripe", () => {
    expect(() =>
      parseServerEnv({
        ...baseEnv,
        BILLING_PROVIDER: "stripe",
        STRIPE_SECRET_KEY: "sk_test_123",
      })
    ).toThrow(/STRIPE_WEBHOOK_SECRET/);
  });

  it("validates Asaas configuration and rejects missing ASAAS_ENVIRONMENT", () => {
    const valid = parseServerEnv({
      ...baseEnv,
      BILLING_PROVIDER: "asaas",
      ASAAS_API_KEY: "$aact_test",
      ASAAS_WEBHOOK_TOKEN: "tok_123",
      ASAAS_ENVIRONMENT: "sandbox",
      CSP_MODE: "enforce",
      TRUSTED_PROXY_STRATEGY: "hops:2",
    });
    expect(valid.CSP_MODE).toBe("enforce");
    expect(valid.TRUSTED_PROXY_STRATEGY).toBe("hops:2");

    expect(() =>
      parseServerEnv({
        ...baseEnv,
        BILLING_PROVIDER: "asaas",
        ASAAS_API_KEY: "$aact_test",
        ASAAS_WEBHOOK_TOKEN: "tok_123",
      })
    ).toThrow(/ASAAS_ENVIRONMENT/);
  });

  it("rejects invalid TRUSTED_PROXY_STRATEGY values", () => {
    expect(() =>
      parseServerEnv({
        ...baseEnv,
        BILLING_PROVIDER: "stripe",
        STRIPE_SECRET_KEY: "sk_test_123",
        STRIPE_WEBHOOK_SECRET: "whsec_123",
        TRUSTED_PROXY_STRATEGY: "hops:0",
      })
    ).toThrow();
  });

  it("requires CRON_SECRET (>=16 chars) in production", () => {
    expect(() =>
      parseServerEnv({
        ...baseEnv,
        NODE_ENV: "production",
        BILLING_PROVIDER: "stripe",
        STRIPE_SECRET_KEY: "sk_live_123",
        STRIPE_WEBHOOK_SECRET: "whsec_123",
      })
    ).toThrow(/CRON_SECRET/);
  });

  it("supports lazy SKIP_ENV_VALIDATION in CI build without throwing", () => {
    process.env.SKIP_ENV_VALIDATION = "1";
    process.env.CI = "true";
    delete process.env.NEXT_PUBLIC_PROJECT_URL;

    expect(() => getServerEnv()).not.toThrow();
  });
});
