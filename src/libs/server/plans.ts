import { PaidPlan } from "@/libs/server/billing/types";

/** What org_plan() returns. There is no free-forever plan. */
export type AppPlan = PaidPlan | "trial" | "expired";

/** Feature tier unlocked during the trial. */
export const TRIAL_ACCESS_TIER: PaidPlan = "pro";

/** Tier used for UI feature gating ("free" = base features only). */
export function accessTier(plan: AppPlan): "free" | PaidPlan {
  if (plan === "trial") return TRIAL_ACCESS_TIER;
  if (plan === "expired") return "free";
  return plan;
}
