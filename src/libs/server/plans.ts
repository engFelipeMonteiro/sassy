import Stripe from "stripe";

export const PAID_PLANS = ["starter", "creator", "pro"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];
export type Plan = PaidPlan | "free";

function isPaidPlan(value: unknown): value is PaidPlan {
  return typeof value === "string" && (PAID_PLANS as readonly string[]).includes(value);
}

/**
 * The plan is ALWAYS derived from the Stripe product on the server,
 * never from anything the client sends.
 *
 * Preferred: set `metadata.plan = starter|creator|pro` on the Stripe product.
 * Fallback: product name in the format "Sassy - Starter" (legacy convention).
 */
export function resolvePlanFromProduct(product: Stripe.Product | string | Stripe.DeletedProduct | null): PaidPlan | null {
  if (!product || typeof product === "string" || product.deleted) return null;

  const fromMetadata = product.metadata?.plan?.toLowerCase();
  if (isPaidPlan(fromMetadata)) return fromMetadata;

  const fromName = product.name.split(" - ")[1]?.toLowerCase();
  if (isPaidPlan(fromName)) return fromName;

  return null;
}
