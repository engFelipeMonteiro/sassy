import "server-only";

import { z } from "zod";

const nonEmptyOptional = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().min(1).optional()
);

export const serverEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    NEXT_PUBLIC_PROJECT_URL: z.string().url(),
    NEXT_PUBLIC_SUPABASE_URL: z.string().url(),
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
    SUPABASE_SECRET_KEY: z.string().min(1),
    BILLING_PROVIDER: z.enum(["stripe", "asaas"]).default("stripe"),
    STRIPE_SECRET_KEY: nonEmptyOptional,
    STRIPE_WEBHOOK_SECRET: nonEmptyOptional,
    ASAAS_API_KEY: nonEmptyOptional,
    ASAAS_WEBHOOK_TOKEN: nonEmptyOptional,
    ASAAS_ENVIRONMENT: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.enum(["sandbox", "production"]).optional()
    ),
    ASAAS_ACCOUNT_ID: nonEmptyOptional,
    CRON_SECRET: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().min(16).optional()
    ),
    CSP_MODE: z.enum(["report-only", "enforce"]).default("report-only"),
    TRUSTED_PROXY_STRATEGY: z
      .union([z.enum(["vercel", "cloudflare", "none"]), z.string().regex(/^hops:[1-9]$/)])
      .default("vercel"),
    CNPJ_FALLBACK_URL_TEMPLATE: nonEmptyOptional,
  })
  .superRefine((data, ctx) => {
    if (data.BILLING_PROVIDER === "stripe") {
      if (!data.STRIPE_SECRET_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["STRIPE_SECRET_KEY"],
          message: "STRIPE_SECRET_KEY is required when BILLING_PROVIDER=stripe",
        });
      }
      if (!data.STRIPE_WEBHOOK_SECRET) {
        ctx.addIssue({
          code: "custom",
          path: ["STRIPE_WEBHOOK_SECRET"],
          message: "STRIPE_WEBHOOK_SECRET is required when BILLING_PROVIDER=stripe",
        });
      }
    }

    if (data.BILLING_PROVIDER === "asaas") {
      if (!data.ASAAS_API_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["ASAAS_API_KEY"],
          message: "ASAAS_API_KEY is required when BILLING_PROVIDER=asaas",
        });
      }
      if (!data.ASAAS_WEBHOOK_TOKEN) {
        ctx.addIssue({
          code: "custom",
          path: ["ASAAS_WEBHOOK_TOKEN"],
          message: "ASAAS_WEBHOOK_TOKEN is required when BILLING_PROVIDER=asaas",
        });
      }
      if (!data.ASAAS_ENVIRONMENT) {
        ctx.addIssue({
          code: "custom",
          path: ["ASAAS_ENVIRONMENT"],
          message: "ASAAS_ENVIRONMENT is required when BILLING_PROVIDER=asaas",
        });
      }
    }

    if (data.NODE_ENV === "production" && !data.CRON_SECRET) {
      ctx.addIssue({
        code: "custom",
        path: ["CRON_SECRET"],
        message: "CRON_SECRET (>= 16 chars) is required in production",
      });
    }
  });

export type ServerEnv = z.infer<typeof serverEnvSchema>;

let cachedEnv: ServerEnv | null = null;

export function parseServerEnv(raw: Record<string, string | undefined>): ServerEnv {
  return serverEnvSchema.parse(raw);
}

/**
 * Lazy-validated server environment. Never validates at module-import time so
 * `next build` in CI can succeed without runtime-only secrets.
 */
export function getServerEnv(): ServerEnv {
  if (cachedEnv) return cachedEnv;

  const skipAllowed =
    process.env.SKIP_ENV_VALIDATION === "1" &&
    (process.env.NODE_ENV !== "production" || process.env.CI === "true");

  if (skipAllowed) {
    return process.env as unknown as ServerEnv;
  }

  cachedEnv = parseServerEnv(process.env);
  return cachedEnv;
}

export function resetServerEnvCache(): void {
  cachedEnv = null;
}
