import { SupabaseClient } from "@supabase/supabase-js";

import { AppPlan } from "@/libs/server/plans";

export type OrgRole = "owner" | "admin" | "member";
export type InvitableRole = "admin" | "member";

export type ActiveOrg = {
  id: string;
  name: string;
  isPersonal: boolean;
  role: OrgRole;
  cnpj: string | null;
  trialEndsAt: string | null;
};

export type OrgInvitationRecord = {
  id: string;
  org_id: string;
  email: string;
  role: InvitableRole;
  invited_by: string | null;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

export type OrgMemberRecord = {
  user_id: string;
  role: OrgRole;
  created_at: string;
};

export const ACTIVE_ORG_COOKIE = "active_org";

/**
 * Must be constructed with the USER-scoped client (publishable key + cookies),
 * so RLS guarantees the user only ever sees/mutates orgs they belong to.
 */
export default class OrganizationService {
  constructor(private supabase: SupabaseClient) {}

  async listForUser(userId: string): Promise<ActiveOrg[]> {
    const { data, error } = await this.supabase
      .from("memberships")
      .select("role, organizations!inner(id, name, is_personal, cnpj, trial_ends_at)")
      .eq("user_id", userId)
      .order("created_at", { ascending: true });

    if (error) throw error;

    return (data ?? []).map((row) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const org = row.organizations as any;
      return {
        id: org.id,
        name: org.name,
        isPersonal: org.is_personal,
        role: row.role as OrgRole,
        cnpj: org.cnpj ?? null,
        trialEndsAt: org.trial_ends_at ?? null,
      };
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

  /** org_plan() itself rejects callers who are not members of the org. */
  async getPlan(orgId: string): Promise<AppPlan> {
    const { data, error } = await this.supabase.rpc("org_plan", { p_org_id: orgId });
    if (error) throw error;
    return ((data as string) || "expired") as AppPlan;
  }

  async createOrganization(name: string): Promise<string> {
    const { data, error } = await this.supabase.rpc("create_organization", { p_name: name });
    if (error) throw error;
    return String(data);
  }

  async listMembers(orgId: string): Promise<OrgMemberRecord[]> {
    const { data, error } = await this.supabase
      .from("memberships")
      .select("user_id, role, created_at")
      .eq("org_id", orgId)
      .order("created_at", { ascending: true });
    if (error) throw error;
    return (data ?? []) as OrgMemberRecord[];
  }

  async listInvitations(orgId: string): Promise<OrgInvitationRecord[]> {
    const { data, error } = await this.supabase
      .from("org_invitations")
      .select("id, org_id, email, role, invited_by, expires_at, accepted_at, revoked_at, created_at")
      .eq("org_id", orgId)
      .is("accepted_at", null)
      .is("revoked_at", null)
      .order("created_at", { ascending: false });
    if (error) throw error;
    return (data ?? []) as OrgInvitationRecord[];
  }

  async createInvitation(input: {
    orgId: string;
    email: string;
    role: InvitableRole;
    tokenHash: string;
    invitedBy: string;
  }): Promise<OrgInvitationRecord> {
    const { data, error } = await this.supabase
      .from("org_invitations")
      .insert({
        org_id: input.orgId,
        email: input.email.trim().toLowerCase(),
        role: input.role,
        token_hash: input.tokenHash,
        invited_by: input.invitedBy,
      })
      .select("id, org_id, email, role, invited_by, expires_at, accepted_at, revoked_at, created_at")
      .single();
    if (error) throw error;
    return data as OrgInvitationRecord;
  }

  async revokeInvitation(invitationId: string): Promise<void> {
    const { error } = await this.supabase
      .from("org_invitations")
      .delete()
      .eq("id", invitationId);
    if (error) throw error;
  }

  async acceptInvitation(token: string): Promise<string> {
    const { data, error } = await this.supabase.rpc("accept_org_invitation", {
      p_token: token,
    });
    if (error) throw error;
    return String(data);
  }

  async transferOwnership(orgId: string, newOwnerId: string): Promise<void> {
    const { error } = await this.supabase.rpc("transfer_org_ownership", {
      p_org_id: orgId,
      p_new_owner_id: newOwnerId,
    });
    if (error) throw error;
  }
}
