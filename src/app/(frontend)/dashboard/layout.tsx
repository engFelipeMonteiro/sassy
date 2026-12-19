import { Navbar } from "@/components/v1/Dashboard/Navbar";
import TermsConsentGate from "@/components/v1/TermsConsentGate";
import { getRequestContext } from "@/libs/server/context";

type Props = {
  children: React.ReactNode;
};

export default async function DashboardLayout({ children }: Props) {
  const ctx = await getRequestContext();

  return (
    <>
      <Navbar />
      <div className="flex h-screen bg-white">
        <div className="flex-1 flex flex-col">
          {ctx && !ctx.hasTermsConsent ? <TermsConsentGate /> : children}
        </div>
      </div>
    </>
  );
}
