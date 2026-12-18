import { cookies } from "next/headers";

import { User } from "@supabase/supabase-js";

import { hasAcceptedCurrentTerms } from "@/libs/server/consent";
import { HttpError } from "@/libs/server/http";
import { AppPlan } from "@/libs/server/plans";
import { createClient } from "@/libs/supabase/server";
import OrganizationService, { ACTIVE_ORG_COOKIE, ActiveOrg, OrgRole } from "@/services/organization";

export type RequestContext = {
  user: User;
  org: ActiveOrg;
  plan: AppPlan;
  hasTermsConsent: boolean;
};

/**
 * Single source of truth for "who is calling and on behalf of which org".
 * Identity comes from the Supabase session cookie (validated with getUser,
 * which hits the Auth server), never from the request body/query/headers.
 */
export async function getRequestContext(): Promise<RequestContext | null> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  const user = data?.user;
  if (!user) return null;

  const orgService = new OrganizationService(supabase);
  const preferred = (await cookies()).get(ACTIVE_ORG_COOKIE)?.value ?? null;
  const org = await orgService.resolveActive(user.id, preferred);
  if (!org) return null;

  const [plan, hasTermsConsent] = await Promise.all([
    orgService.getPlan(org.id),
    hasAcceptedCurrentTerms(supabase, user.id),
  ]);
  return { user, org, plan, hasTermsConsent };
}

export async function requireContext(
  roles?: OrgRole[],
  options: { requireConsent?: boolean } = {}
): Promise<RequestContext> {
  const ctx = await getRequestContext();
  if (!ctx) throw new HttpError(401, "Not authenticated");
  if (options.requireConsent !== false && !ctx.hasTermsConsent) {
    throw new HttpError(403, "Terms of service acceptance required");
  }
  if (roles && !roles.includes(ctx.org.role)) {
    throw new HttpError(403, "Insufficient permissions for this organization");
  }
  return ctx;
}

/** Requires an authenticated org member with a non-expired plan or trial. */
export async function requireActivePlan(roles?: OrgRole[]): Promise<RequestContext> {
  const ctx = await requireContext(roles);
  if (ctx.plan === "expired") {
    throw new HttpError(402, "Active subscription or trial required");
  }
  return ctx;
}
