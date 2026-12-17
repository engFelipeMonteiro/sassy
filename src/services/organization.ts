import { SupabaseClient } from "@supabase/supabase-js";

export type OrgRole = "owner" | "admin" | "member";

export type ActiveOrg = {
  id: string;
  name: string;
  isPersonal: boolean;
  role: OrgRole;
};

export const ACTIVE_ORG_COOKIE = "active_org";

/**
 * Must be constructed with the USER-scoped client (publishable key + cookies),
 * so RLS guarantees the user only ever sees orgs they belong to.
 */
export default class OrganizationService {
  constructor(private supabase: SupabaseClient) {}

  async listForUser(userId: string): Promise<ActiveOrg[]> {
    const { data, error } = await this.supabase
      .from("memberships")
      .select("role, organizations!inner(id, name, is_personal)")
      .eq("user_id", userId)
      .order("created_at", { ascending: true });

    if (error) throw error;

    return (data ?? []).map((row) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const org = row.organizations as any;
      return { id: org.id, name: org.name, isPersonal: org.is_personal, role: row.role as OrgRole };
    });
  }

  /**
   * Picks the org from the `active_org` cookie only if the user is a member;
   * otherwise falls back to the personal org (or the first membership).
   */
  async resolveActive(userId: string, preferredOrgId?: string | null): Promise<ActiveOrg | null> {
    const orgs = await this.listForUser(userId);
    if (orgs.length === 0) return null;

    return (
      orgs.find((o) => o.id === preferredOrgId) ??
      orgs.find((o) => o.isPersonal) ??
      orgs[0]
    );
  }

  async getPlan(orgId: string): Promise<string> {
    const { data, error } = await this.supabase.rpc("org_plan", { p_org_id: orgId });
    if (error) throw error;
    return (data as string) || "free";
  }
}
