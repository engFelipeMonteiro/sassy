import { redirect } from 'next/navigation';

import { Dashboard as DashboardContainer } from "@/components/v1/Dashboard";
import { ModalProvider } from "@/contexts/ModalContext";
import { getRequestContext } from "@/libs/server/context";


export default async function Dashboard() {
  const ctx = await getRequestContext();
  if (!ctx) redirect('/signin');

  return (
    <ModalProvider>
      <div className="bg-white border-b border-gray-200">
        <DashboardContainer plan={ctx.plan as 'free' | 'starter' | 'creator' | 'pro'} />
      </div>
    </ModalProvider>
  );
}


