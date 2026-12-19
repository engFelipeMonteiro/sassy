/**
 * Looks up a CNPJ in a public registry (BrasilAPI, mirroring Receita Federal),
 * with optional fallback URL template for alphanumeric CNPJs (IN RFB 2.229/2024).
 */
export type CnpjInfo = { cnpj: string; legalName: string; active: boolean };

function parseRegistryPayload(cnpj: string, data: Record<string, unknown>): CnpjInfo {
  const legalName = String(data.razao_social ?? data.nome ?? "");
  const rawStatus = String(
    data.descricao_situacao_cadastral ?? data.situacao ?? ""
  ).toUpperCase();
  return {
    cnpj,
    legalName,
    active: rawStatus === "ATIVA",
  };
}

async function fetchJson(url: string, signal: AbortSignal): Promise<Response> {
  return fetch(url, {
    signal,
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
}

export async function lookupCnpj(cnpj: string): Promise<CnpjInfo | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  const isAlphanumeric = /[A-Z]/.test(cnpj);
  const fallbackTemplate = process.env.CNPJ_FALLBACK_URL_TEMPLATE?.trim();

  try {
    const primaryRes = await fetchJson(
      `https://brasilapi.com.br/api/cnpj/v1/${cnpj}`,
      controller.signal
    );

    if (primaryRes.ok) {
      return parseRegistryPayload(cnpj, (await primaryRes.json()) as Record<string, unknown>);
    }

    if (isAlphanumeric && (primaryRes.status === 400 || primaryRes.status === 404)) {
      if (fallbackTemplate) {
        const fallbackUrl = fallbackTemplate.replace("{cnpj}", encodeURIComponent(cnpj));
        const fallbackRes = await fetchJson(fallbackUrl, controller.signal);
        if (fallbackRes.status === 404) return null;
        if (!fallbackRes.ok) {
          throw new Error(`Fallback CNPJ lookup failed with status ${fallbackRes.status}`);
        }
        return parseRegistryPayload(cnpj, (await fallbackRes.json()) as Record<string, unknown>);
      }
      if (primaryRes.status === 400) {
        throw new Error("Primary CNPJ registry does not support alphanumeric CNPJ yet");
      }
      return null;
    }

    if (primaryRes.status === 404) return null;
    throw new Error(`CNPJ lookup failed with status ${primaryRes.status}`);
  } finally {
    clearTimeout(timeout);
  }
}
