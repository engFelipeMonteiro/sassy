"use client";

import { useRouter } from "next/navigation";

import { useEffect, useState } from "react";

import { useToast } from "@/contexts/ToastContext";

import ButtonComponent from "./Button";

type OrgSummary = {
  id: string;
  name: string;
  isPersonal: boolean;
  role: "owner" | "admin" | "member";
};

type InvitationSummary = {
  id: string;
  email: string;
  role: "admin" | "member";
  expires_at: string;
};

export default function OrgManagement({
  activeOrg,
  organizations,
  initialInviteToken = "",
}: {
  activeOrg: OrgSummary;
  organizations: OrgSummary[];
  initialInviteToken?: string;
}) {
  const router = useRouter();
  const { addToast } = useToast();

  const [newOrgName, setNewOrgName] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"admin" | "member">("member");
  const [inviteToken, setInviteToken] = useState(initialInviteToken);
  const [invitations, setInvitations] = useState<InvitationSummary[]>([]);
  const [lastInviteLink, setLastInviteLink] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const canManageInvites = activeOrg.role === "owner" || activeOrg.role === "admin";

  useEffect(() => {
    if (!canManageInvites) return;
    let mounted = true;
    fetch("/api/v1/orgs/invitations")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (mounted && Array.isArray(data?.invitations)) {
          setInvitations(data.invitations);
        }
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, [activeOrg.id, canManageInvites]);

  async function switchOrg(orgId: string) {
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/orgs/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Falha ao trocar organização.");
      addToast({
        id: Date.now().toString(),
        message: "Organização atualizada",
        description: `Agora atuando em ${data.name}.`,
        type: "success",
      });
      router.refresh();
    } catch (err) {
      addToast({
        id: Date.now().toString(),
        message: "Erro ao trocar organização",
        description: err instanceof Error ? err.message : "Tente novamente.",
        type: "error",
      });
    } finally {
      setIsLoading(false);
    }
  }

  async function createOrg() {
    if (!newOrgName.trim()) return;
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/orgs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newOrgName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Falha ao criar organização.");
      setNewOrgName("");
      addToast({
        id: Date.now().toString(),
        message: "Organização criada",
        description: `${data.name} definida como ativa.`,
        type: "success",
      });
      router.refresh();
    } catch (err) {
      addToast({
        id: Date.now().toString(),
        message: "Erro ao criar organização",
        description: err instanceof Error ? err.message : "Tente novamente.",
        type: "error",
      });
    } finally {
      setIsLoading(false);
    }
  }

  async function sendInvite() {
    if (!inviteEmail.trim()) return;
    setIsLoading(true);
    setLastInviteLink(null);
    try {
      const res = await fetch("/api/v1/orgs/invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Falha ao criar convite.");
      setInviteEmail("");
      setInvitations((prev) => [data.invitation, ...prev]);
      setLastInviteLink(data.inviteUrl ?? data.inviteToken ?? null);
      addToast({
        id: Date.now().toString(),
        message: "Convite criado",
        description: `Convite gerado para ${data.invitation.email}.`,
        type: "success",
      });
    } catch (err) {
      addToast({
        id: Date.now().toString(),
        message: "Erro ao convidar",
        description: err instanceof Error ? err.message : "Tente novamente.",
        type: "error",
      });
    } finally {
      setIsLoading(false);
    }
  }

  async function revokeInvite(id: string) {
    setIsLoading(true);
    try {
      const res = await fetch(`/api/v1/orgs/invitations?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data?.error || "Falha ao revogar convite.");
      }
      setInvitations((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      addToast({
        id: Date.now().toString(),
        message: "Erro ao revogar convite",
        description: err instanceof Error ? err.message : "Tente novamente.",
        type: "error",
      });
    } finally {
      setIsLoading(false);
    }
  }

  async function acceptInvite() {
    if (!inviteToken.trim()) return;
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/orgs/invitations/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: inviteToken.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Falha ao aceitar convite.");
      setInviteToken("");
      addToast({
        id: Date.now().toString(),
        message: "Convite aceito",
        description: "Você agora faz parte da organização.",
        type: "success",
      });
      router.refresh();
    } catch (err) {
      addToast({
        id: Date.now().toString(),
        message: "Erro ao aceitar convite",
        description: err instanceof Error ? err.message : "Verifique o token e seu e-mail.",
        type: "error",
      });
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <section className="space-y-6 border-t border-gray-200 pt-6">
      <div className="space-y-2">
        <h2 className="text-lg font-semibold text-gray-900">Organizações</h2>
        <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
          <select
            value={activeOrg.id}
            onChange={(e) => switchOrg(e.target.value)}
            disabled={isLoading}
            className="block w-full px-3 py-2 border border-gray-300 rounded-md bg-white sm:text-sm"
          >
            {organizations.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name} ({org.role})
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col sm:flex-row gap-2 pt-2">
          <input
            type="text"
            value={newOrgName}
            onChange={(e) => setNewOrgName(e.target.value)}
            placeholder="Nome da nova organização"
            maxLength={120}
            className="block w-full px-3 py-2 border border-gray-300 rounded-md sm:text-sm"
          />
          <ButtonComponent type="button" onClick={createOrg} isLoading={isLoading} size="small">
            Criar organização
          </ButtonComponent>
        </div>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-gray-900">Aceitar convite</h3>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={inviteToken}
            onChange={(e) => setInviteToken(e.target.value)}
            placeholder="Token de convite"
            className="block w-full px-3 py-2 border border-gray-300 rounded-md sm:text-sm"
          />
          <ButtonComponent
            type="button"
            variant="outlined"
            onClick={acceptInvite}
            isLoading={isLoading}
            size="small"
          >
            Aceitar
          </ButtonComponent>
        </div>
      </div>

      {canManageInvites && (
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-gray-900">
            Convidar membros para {activeOrg.name}
          </h3>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="email"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="email@empresa.com"
              className="block w-full px-3 py-2 border border-gray-300 rounded-md sm:text-sm"
            />
            <select
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value as "admin" | "member")}
              className="px-3 py-2 border border-gray-300 rounded-md bg-white sm:text-sm"
            >
              <option value="member">member</option>
              {activeOrg.role === "owner" && <option value="admin">admin</option>}
            </select>
            <ButtonComponent type="button" onClick={sendInvite} isLoading={isLoading} size="small">
              Convidar
            </ButtonComponent>
          </div>

          {lastInviteLink && (
            <p className="text-xs text-indigo-800 bg-indigo-50 border border-indigo-200 rounded-md p-2 break-all">
              Link/Token gerado (exibido uma única vez): {lastInviteLink}
            </p>
          )}

          {invitations.length > 0 && (
            <ul className="divide-y divide-gray-200 border border-gray-200 rounded-md">
              {invitations.map((inv) => (
                <li
                  key={inv.id}
                  className="px-3 py-2 flex items-center justify-between text-sm gap-2"
                >
                  <div>
                    <span className="font-medium text-gray-800">{inv.email}</span>{" "}
                    <span className="text-gray-500">({inv.role})</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => revokeInvite(inv.id)}
                    disabled={isLoading}
                    className="text-xs text-red-600 hover:underline"
                  >
                    Revogar
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
