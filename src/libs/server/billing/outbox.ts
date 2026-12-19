import type { SupabaseClient } from "@supabase/supabase-js";

import { buildFinishCheckoutEmail } from "@/constants/finish-checkout-email";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository, { DomainOutboxRow } from "@/services/billing";
import EmailService from "@/services/email";

export const MAX_OUTBOX_ATTEMPTS = 10;

export function computeOutboxBackoffSeconds(attempts: number): number {
  return Math.min(60 * Math.pow(2, Math.max(0, attempts - 1)), 3600);
}

type OutboxDeps = {
  repo?: BillingRepository;
  supabase?: SupabaseClient;
  sendEmail?: (params: {
    from: string;
    to: string[];
    subject: string;
    text: string;
    html: string;
  }) => Promise<void>;
  projectUrl?: string;
};

async function handleOutboxItem(
  item: DomainOutboxRow,
  deps: Required<Pick<OutboxDeps, "supabase" | "sendEmail" | "projectUrl">>
): Promise<void> {
  if (item.event_type === "subscription.activated") {
    const orgId = typeof item.payload?.orgId === "string" ? item.payload.orgId : null;
    const plan = typeof item.payload?.plan === "string" ? item.payload.plan : "starter";
    if (!orgId) {
      throw new Error("Missing orgId in subscription.activated outbox payload");
    }

    const { data: owner, error: ownerErr } = await deps.supabase
      .from("memberships")
      .select("user_id")
      .eq("org_id", orgId)
      .eq("role", "owner")
      .limit(1)
      .maybeSingle();
    if (ownerErr) throw ownerErr;
    if (!owner?.user_id) {
      console.warn(`[outbox] No owner found for org ${orgId}; skipping welcome email`);
      return;
    }

    const { data: userData, error: userErr } = await deps.supabase.auth.admin.getUserById(owner.user_id);
    if (userErr) throw userErr;
    const email = userData?.user?.email;
    if (!email) {
      console.warn(`[outbox] Owner ${owner.user_id} has no email; skipping welcome email`);
      return;
    }

    await deps.sendEmail({
      from: "Sassy - Powerful Micro-SaaS",
      to: [email],
      subject: "Welcome to Sassy!",
      text: "Welcome to Sassy! Your subscription has been activated.",
      html: buildFinishCheckoutEmail({ plan, projectUrl: deps.projectUrl }),
    });
    return;
  }

  if (
    item.event_type === "billing.duplicate_active_subscription" ||
    item.event_type === "billing.security_alert" ||
    item.event_type === "billing.webhook_interrupted"
  ) {
    console.error(`[ALERT][outbox] ${item.event_type}`, JSON.stringify(item.payload));
    return;
  }

  console.warn(`[outbox] Unhandled event type: ${item.event_type}`);
}

export async function dispatchOutboxBatch(
  options: { limit?: number } = {},
  deps: OutboxDeps = {}
): Promise<{ processed: number; sent: number; failed: number; deadLettered: number }> {
  const supabase = deps.supabase ?? supabaseAdminClient;
  const repo = deps.repo ?? new BillingRepository(supabase);
  const projectUrl = deps.projectUrl ?? process.env.NEXT_PUBLIC_PROJECT_URL ?? "http://localhost:3000";
  const sendEmail = deps.sendEmail ?? ((params) => new EmailService().sendEmail(params));

  const batch = await repo.claimOutboxBatch(options.limit ?? 25, MAX_OUTBOX_ATTEMPTS);

  let sent = 0;
  let failed = 0;
  let deadLettered = 0;

  for (const item of batch) {
    try {
      await handleOutboxItem(item, { supabase, sendEmail, projectUrl });
      await repo.completeOutboxItem(item.id);
      sent += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Outbox handler failed";
      const isDeadLetter = item.attempts >= MAX_OUTBOX_ATTEMPTS;
      if (isDeadLetter) {
        deadLettered += 1;
        console.error(`[DEAD_LETTER][outbox] item=${item.id} type=${item.event_type} attempts=${item.attempts}: ${msg}`);
      }
      failed += 1;
      await repo.failOutboxItem(
        item.id,
        msg,
        isDeadLetter ? null : computeOutboxBackoffSeconds(item.attempts)
      );
    }
  }

  return { processed: batch.length, sent, failed, deadLettered };
}
