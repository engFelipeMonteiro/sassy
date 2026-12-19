/**
 * Looks up a CNPJ in a public registry (BrasilAPI, which mirrors Receita Federal).
 * Swap the URL/parsing here if you prefer ReceitaWS, CNPJá, etc.
 */
export type CnpjInfo = { cnpj: string; legalName: string; active: boolean };

export async function lookupCnpj(cnpj: string): Promise<CnpjInfo | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, {
      signal: controller.signal,
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`CNPJ lookup failed with status ${res.status}`);

    const data = await res.json();
    return {
      cnpj,
      legalName: String(data.razao_social ?? ""),
      active: String(data.descricao_situacao_cadastral ?? "").toUpperCase() === "ATIVA",
    };
  } finally {
    clearTimeout(timeout);
  }
}
