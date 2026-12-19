import { redirect } from "next/navigation";

import ManageBilling, { SubscriptionOverviewDTO } from "@/components/v1/ManageBilling";
import PricingSection from "@/components/v1/Pricing";
import TrialActivation from "@/components/v1/TrialActivation";
import { getPaymentGateway } from "@/libs/server/billing";
import { getRequestContext } from "@/libs/server/context";
import { createClient } from "@/libs/supabase/server";
import BillingRepository from "@/services/billing";
import { capitalize } from "@/utils/capitalize";
import { loadTranslationsSSR } from "@/utils/loadTranslationsSSR";

export default async function Subscription({
  searchParams,
}: {
  searchParams?: Promise<{ setupTaxId?: string }>;
}) {
  const { translate } = await loadTranslationsSSR();
  const ctx = await getRequestContext();
  if (!ctx) redirect("/signin");

  const resolvedParams = searchParams ? await searchParams : {};
  const plan = ctx.plan;
  const paidPlan = plan === "trial" || plan === "expired" ? null : plan;
  const isPaid = paidPlan !== null;
  const canManageBilling = ctx.org.role === "owner" || ctx.org.role === "admin";

  const supabase = await createClient();
  const repo = new BillingRepository(supabase);
  const [sub, billingProfile] = await Promise.all([
    repo.getLatestSubscription(ctx.org.id),
    canManageBilling ? repo.getOrgBillingProfile(ctx.org.id) : Promise.resolve(null),
  ]);

  const gateway = getPaymentGateway(sub?.provider);
  const capabilities = gateway.capabilities;

  const initialOverview: SubscriptionOverviewDTO = {
    orgId: ctx.org.id,
    plan,
    provider: gateway.id,
    capabilities,
    status: sub?.status ?? null,
    currentPeriodEnd: sub?.current_period_end ?? null,
    cancelAtPeriodEnd: sub?.cancel_at_period_end ?? false,
    pendingInvoiceUrl: capabilities.invoiceLink ? sub?.pending_invoice_url ?? null : null,
    scheduledPlanId: null,
    hasPendingReplacement: false,
    hasBillingProfile: Boolean(billingProfile),
  };

  const showManageBilling =
    canManageBilling &&
    (isPaid ||
      Boolean(initialOverview.pendingInvoiceUrl) ||
      capabilities.requiresTaxId ||
      sub?.status === "incomplete" ||
      sub?.status === "past_due" ||
      sub?.status === "paused");

  const currentPlanText = translate("pages.subscription.plan.description");
  const currentPlan = capitalize(plan);

  return (
    <div className="bg-white">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div className="bg-white p-6 rounded-lg shadow-md space-y-6">
          <div className="space-y-4">
            <div className="flex justify-between items-center">
              <div>
                <h2 className="text-2xl font-semibold text-gray-800">
                  {translate("pages.subscription.plan.title")}
                </h2>
                <p className="text-lg text-gray-600">
                  {currentPlanText.replace("{plan}", currentPlan)}
                </p>
              </div>
            </div>
            {showManageBilling && (
              <ManageBilling
                initialState={initialOverview}
                highlightTaxId={resolvedParams?.setupTaxId === "1"}
              />
            )}
            {!isPaid && canManageBilling && (
              <TrialActivation
                status={plan === "trial" ? "active" : ctx.org.trialEndsAt ? "used" : "available"}
                trialEndsAt={ctx.org.trialEndsAt}
              />
            )}
          </div>
        </div>
        <div className="mt-12">
          <PricingSection
            selectedOption={paidPlan ?? "preview"}
            hasFreeplan={false}
            canChangePlanInApp={Boolean(
              isPaid && capabilities.inAppPlanChange && !sub?.cancel_at_period_end
            )}
          />
        </div>
      </div>
    </div>
  );
}
