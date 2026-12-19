import { redirect } from "next/navigation";

import ManageBilling from "@/components/v1/ManageBilling";
import PricingSection from "@/components/v1/Pricing";
import TrialActivation from "@/components/v1/TrialActivation";
import { getRequestContext } from "@/libs/server/context";
import { capitalize } from "@/utils/capitalize";
import { loadTranslationsSSR } from "@/utils/loadTranslationsSSR";

export default async function Subscription() {
  const { translate } = await loadTranslationsSSR();
  const ctx = await getRequestContext();
  if (!ctx) redirect("/signin");
  const plan = ctx.plan;
  const paidPlan = plan === "trial" || plan === "expired" ? null : plan;
  const isPaid = paidPlan !== null;
  const canManageBilling = ctx.org.role === "owner" || ctx.org.role === "admin";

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
            {isPaid && canManageBilling && <ManageBilling />}
            {!isPaid && canManageBilling && (
              <TrialActivation
                status={plan === "trial" ? "active" : ctx.org.trialEndsAt ? "used" : "available"}
                trialEndsAt={ctx.org.trialEndsAt}
              />
            )}
          </div>
        </div>
        <div className="mt-12">
          <PricingSection selectedOption={paidPlan ?? "preview"} hasFreeplan={false} />
        </div>
      </div>
    </div>
  );
}
