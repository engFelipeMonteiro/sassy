import type { SupabaseClient } from "@supabase/supabase-js";

import OrganizationService from "@/services/organization";

describe("OrganizationService (Phase 5 DOM-ORG-02)", () => {
  it("resolves preferred org when member, falling back to personal org otherwise", async () => {
    const order = jest.fn().mockResolvedValue({
      data: [
        {
          role: "owner",
          organizations: {
            id: "org-personal",
            name: "Personal",
            is_personal: true,
            cnpj: null,
            trial_ends_at: null,
          },
        },
        {
          role: "admin",
          organizations: {
            id: "org-team",
            name: "Team",
            is_personal: false,
            cnpj: null,
            trial_ends_at: null,
          },
        },
      ],
      error: null,
    });
    const eq = jest.fn().mockReturnValue({ order });
    const select = jest.fn().mockReturnValue({ eq });
    const from = jest.fn().mockReturnValue({ select });
    const service = new OrganizationService({ from } as unknown as SupabaseClient);

    expect((await service.resolveActive("u1", "org-team"))?.id).toBe("org-team");
    expect((await service.resolveActive("u1", "org-not-member"))?.id).toBe("org-personal");
  });

  it("calls create_organization, accept_org_invitation, and transfer_org_ownership RPCs", async () => {
    const rpc = jest
      .fn()
      .mockResolvedValueOnce({ data: "new-org-id", error: null })
      .mockResolvedValueOnce({ data: "joined-org-id", error: null })
      .mockResolvedValueOnce({ data: null, error: null });

    const service = new OrganizationService({ rpc } as unknown as SupabaseClient);

    expect(await service.createOrganization("Acme Corp")).toBe("new-org-id");
    expect(rpc).toHaveBeenNthCalledWith(1, "create_organization", { p_name: "Acme Corp" });

    expect(await service.acceptInvitation("raw-token-abc")).toBe("joined-org-id");
    expect(rpc).toHaveBeenNthCalledWith(2, "accept_org_invitation", { p_token: "raw-token-abc" });

    await service.transferOwnership("org-1", "user-2");
    expect(rpc).toHaveBeenNthCalledWith(3, "transfer_org_ownership", {
      p_org_id: "org-1",
      p_new_owner_id: "user-2",
    });
  });
});
