import { headers } from "next/headers";

import { HttpError } from "@/libs/server/http";
import { supabaseAdminClient } from "@/libs/supabase/admin";

export type Rule = { key: string; limit: number; windowSeconds: number };
export type RateLimitMode = "fail-open" | "fail-closed";

/**
 * Extracts client IP according to TRUSTED_PROXY_STRATEGY:
 * - "vercel": uses x-vercel-forwarded-for (platform-rewritten) or first x-forwarded-for hop
 * - "cloudflare": uses cf-connecting-ip (requires origin firewall restricted to Cloudflare IPs)
 * - "hops:<1..9>": picks the Nth entry from the right in x-forwarded-for
 * - "none": ignores proxy forwarding headers ("unknown")
 */
export function extractClientIp(
  h: Pick<Headers, "get">,
  strategy = process.env.TRUSTED_PROXY_STRATEGY || "vercel"
): string {
  if (strategy === "vercel") {
    return (
      h.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ||
      h.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "unknown"
    );
  }

  if (strategy === "cloudflare") {
    return h.get("cf-connecting-ip")?.trim() || "unknown";
  }

  const hopsMatch = /^hops:([1-9])$/.exec(strategy);
  if (hopsMatch) {
    const n = Number(hopsMatch[1]);
    const parts = (h.get("x-forwarded-for") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.length >= n ? parts[parts.length - n] : "unknown";
  }

  return "unknown";
}

export async function clientIp(): Promise<string> {
  return extractClientIp(await headers());
}

/**
 * Throws 429 if ANY rule is exceeded.
 * Default mode is "fail-open" for auth login/signup endpoints; critical abuse
 * or financial endpoints must pass `{ mode: "fail-closed" }` (throws 503).
 */
export async function enforceRateLimit(
  rules: Rule | Rule[],
  options: { mode?: RateLimitMode } = {}
): Promise<void> {
  const mode = options.mode ?? "fail-open";
  const list = Array.isArray(rules) ? rules : [rules];

  for (const rule of list) {
    const { data, error } = await supabaseAdminClient.rpc("rate_limit_hit", {
      p_key: rule.key,
      p_limit: rule.limit,
      p_window_seconds: rule.windowSeconds,
    });

    if (error) {
      if (mode === "fail-closed") {
        console.error("[rate-limit] check failed (fail-closed)", error);
        throw new HttpError(503, "Service temporarily unavailable. Please try again later.");
      }
      console.error("[rate-limit] check failed, allowing request", error);
      continue;
    }

    if (data === false) {
      throw new HttpError(429, "Too many requests. Please try again later.");
    }
  }
}

const MIN = 60;
const HOUR = 60 * MIN;

/** Central place to tune limits. */
export const limits = {
  signinIp: (ip: string): Rule => ({ key: `signin:ip:${ip}`, limit: 20, windowSeconds: 10 * MIN }),
  signinIpEmail: (ip: string, email: string): Rule => ({
    key: `signin:ip-email:${ip}:${email}`,
    limit: 10,
    windowSeconds: 10 * MIN,
  }),
  signinEmailGlobal: (email: string): Rule => ({
    key: `signin:email:${email}`,
    limit: 50,
    windowSeconds: 15 * MIN,
  }),
  signupIp: (ip: string): Rule => ({ key: `signup:ip:${ip}`, limit: 5, windowSeconds: HOUR }),
  forgotIp: (ip: string): Rule => ({ key: `forgot:ip:${ip}`, limit: 5, windowSeconds: HOUR }),
  forgotEmail: (email: string): Rule => ({ key: `forgot:email:${email}`, limit: 3, windowSeconds: HOUR }),
  confirmIp: (ip: string): Rule => ({ key: `confirm:ip:${ip}`, limit: 20, windowSeconds: 10 * MIN }),
  recoveryIp: (ip: string): Rule => ({ key: `recovery:ip:${ip}`, limit: 10, windowSeconds: 10 * MIN }),
  passwordUser: (userId: string): Rule => ({ key: `newpwd:user:${userId}`, limit: 5, windowSeconds: HOUR }),
  oauthIp: (ip: string): Rule => ({ key: `oauth:ip:${ip}`, limit: 30, windowSeconds: 10 * MIN }),
  billingUser: (userId: string): Rule => ({ key: `billing:user:${userId}`, limit: 10, windowSeconds: 10 * MIN }),
  trialUser: (userId: string): Rule => ({ key: `trial:user:${userId}`, limit: 10, windowSeconds: HOUR }),
  trialOrg: (orgId: string): Rule => ({ key: `trial:org:${orgId}`, limit: 5, windowSeconds: HOUR }),
  createOrgUser: (userId: string): Rule => ({ key: `org-create:user:${userId}`, limit: 5, windowSeconds: HOUR }),
  inviteUser: (userId: string): Rule => ({ key: `org-invite:user:${userId}`, limit: 20, windowSeconds: HOUR }),
  consentUser: (userId: string): Rule => ({ key: `consent:user:${userId}`, limit: 10, windowSeconds: 10 * MIN }),
};
