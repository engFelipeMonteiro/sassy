import { redirect } from "next/navigation";

import OrgManagement from "@/components/v1/OrgManagement";
import SettingsOptions from "@/components/v1/SettingsOptions";
import { getRequestContext } from "@/libs/server/context";
import { createClient } from "@/libs/supabase/server";
import OrganizationService from "@/services/organization";
import { capitalize } from "@/utils/capitalize";
import { loadTranslationsSSR } from "@/utils/loadTranslationsSSR";

export default async function Settings({
  searchParams,
}: {
  searchParams?: Promise<{ inviteToken?: string }>;
}) {
  const { translate } = await loadTranslationsSSR();
  const ctx = await getRequestContext();
  if (!ctx) redirect("/signin");

  const resolvedParams = searchParams ? await searchParams : {};
  const data = ctx.user;
  const orgs = await new OrganizationService(await createClient()).listForUser(data.id);

  return (
    <>
      <main className="flex-1 flex justify-center p-6 bg-white pt-18">
        <div className="w-full max-w-3xl space-y-6">
          <div className="space-y-4">
            {data?.user_metadata?.name && (
              <div>
                <label className="block text-sm font-medium text-gray-700">
                  {translate("pages.settings.name")}
                </label>
                <input
                  type="text"
                  value={data?.user_metadata?.name}
                  readOnly
                  className="mt-1 block w-full px-3 py-2 border border-gray-300 rounded-md shadow-xs bg-gray-100 text-gray-700 focus:outline-hidden sm:text-sm"
                />
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-gray-700">
                {translate("pages.settings.email")}
              </label>
              <input
                type="email"
                value={data?.email}
                readOnly
                className="mt-1 block w-full px-3 py-2 border border-gray-300 rounded-md shadow-xs bg-gray-100 text-gray-700 focus:outline-hidden sm:text-sm"
              />
            </div>
          </div>

          <SettingsOptions
            currentPlan={capitalize(ctx.plan)}
            userEmail={data?.email}
          />

          <OrgManagement
            activeOrg={{
              id: ctx.org.id,
              name: ctx.org.name,
              isPersonal: ctx.org.isPersonal,
              role: ctx.org.role,
            }}
            organizations={orgs.map((o) => ({
              id: o.id,
              name: o.name,
              isPersonal: o.isPersonal,
              role: o.role,
            }))}
            initialInviteToken={resolvedParams?.inviteToken ?? ""}
          />
        </div>
      </main>
    </>
  );
}
