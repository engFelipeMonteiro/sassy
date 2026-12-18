import "server-only";

import { RECOVERY_AMR_MAX_AGE_SECONDS } from "@/constants/auth";

type AmrEntry = {
  method?: unknown;
  timestamp?: unknown;
};

/**
 * Returns true when the validated JWT `amr` claim contains a fresh `recovery`
 * or `otp` authentication event within RECOVERY_AMR_MAX_AGE_SECONDS (10 min).
 */
export function hasRecentRecoveryAmr(
  claims: Record<string, unknown> | null | undefined,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): boolean {
  const amr = claims?.amr;
  if (!Array.isArray(amr)) return false;

  return amr.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { method, timestamp } = entry as AmrEntry;
    if (method !== "recovery" && method !== "otp") return false;
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return false;
    const age = nowEpochSeconds - timestamp;
    return age >= -30 && age <= RECOVERY_AMR_MAX_AGE_SECONDS;
  });
}
