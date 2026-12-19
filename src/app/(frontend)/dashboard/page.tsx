import { redirect } from 'next/navigation';

import { Dashboard as DashboardContainer } from "@/components/v1/Dashboard";
import { ModalProvider } from "@/contexts/ModalContext";
import { getRequestContext } from "@/libs/server/context";
import { accessTier } from "@/libs/server/plans";


export default async function Dashboard() {
  const ctx = await getRequestContext();
  if (!ctx) redirect('/signin');
  if (!ctx.hasTermsConsent) return null;
  // Trial over and no subscription: send to the paywall.
  if (ctx.plan === 'expired') redirect('/dashboard/subscription');

  return (
    <ModalProvider>
      <div className="bg-white border-b border-gray-200">
        <DashboardContainer plan={accessTier(ctx.plan)} />
      </div>
    </ModalProvider>
  );
}


