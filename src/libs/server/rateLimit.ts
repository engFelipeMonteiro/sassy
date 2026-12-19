import { headers } from "next/headers";

import { HttpError } from "@/libs/server/http";
import { supabaseServerClient } from "@/libs/supabase/server";

type Rule = { key: string; limit: number; windowSeconds: number };

/**
 * Client IP as seen by the platform proxy. On Vercel/most proxies the first
 * x-forwarded-for entry is the client. Adjust if you run behind another proxy.
 */
export async function clientIp(): Promise<string> {
  const h = await headers();
  return (
    h.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    h.get("x-real-ip")?.trim() ||
    "unknown"
  );
}

/**
 * Throws 429 if ANY rule is exceeded. Fails open (logs and allows) if the
 * database is unreachable, so an outage doesn't lock everyone out.
 */
export async function enforceRateLimit(...rules: Rule[]): Promise<void> {
  for (const rule of rules) {
    const { data, error } = await supabaseServerClient.rpc("rate_limit_hit", {
      p_key: rule.key,
      p_limit: rule.limit,
      p_window_seconds: rule.windowSeconds,
    });

    if (error) {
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
  signinEmail: (email: string): Rule => ({ key: `signin:email:${email}`, limit: 10, windowSeconds: 10 * MIN }),
  signupIp: (ip: string): Rule => ({ key: `signup:ip:${ip}`, limit: 5, windowSeconds: HOUR }),
  forgotIp: (ip: string): Rule => ({ key: `forgot:ip:${ip}`, limit: 5, windowSeconds: HOUR }),
  forgotEmail: (email: string): Rule => ({ key: `forgot:email:${email}`, limit: 3, windowSeconds: HOUR }),
  confirmIp: (ip: string): Rule => ({ key: `confirm:ip:${ip}`, limit: 20, windowSeconds: 10 * MIN }),
  passwordUser: (userId: string): Rule => ({ key: `newpwd:user:${userId}`, limit: 5, windowSeconds: HOUR }),
  oauthIp: (ip: string): Rule => ({ key: `oauth:ip:${ip}`, limit: 30, windowSeconds: 10 * MIN }),
  billingUser: (userId: string): Rule => ({ key: `billing:user:${userId}`, limit: 10, windowSeconds: 10 * MIN }),
  trialUser: (userId: string): Rule => ({ key: `trial:user:${userId}`, limit: 10, windowSeconds: HOUR }),
  trialOrg: (orgId: string): Rule => ({ key: `trial:org:${orgId}`, limit: 5, windowSeconds: HOUR }),
};
