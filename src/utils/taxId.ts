import { normalizeCnpj } from "./cnpj";

export type TaxIdType = "cpf" | "cnpj";

export type NormalizedTaxId = {
  taxId: string;
  type: TaxIdType;
};

/**
 * Strips punctuation and validates Brazilian CPF (11 digits, check digits mod 11,
 * rejecting repeated-digit sequences like `11111111111`).
 */
export function normalizeCpf(input: string): string | null {
  const cleaned = input.replace(/[.\-\s]/g, "");
  if (!/^[0-9]{11}$/.test(cleaned)) return null;
  if (/^(\d)\1{10}$/.test(cleaned)) return null;

  const calcDigit = (base: string, initialWeight: number): number => {
    let sum = 0;
    for (let i = 0; i < base.length; i += 1) {
      sum += Number(base[i]) * (initialWeight - i);
    }
    const mod = (sum * 10) % 11;
    return mod === 10 ? 0 : mod;
  };

  const d1 = calcDigit(cleaned.slice(0, 9), 10);
  const d2 = calcDigit(cleaned.slice(0, 10), 11);

  return d1 === Number(cleaned[9]) && d2 === Number(cleaned[10]) ? cleaned : null;
}

/**
 * Validates and normalizes either a Brazilian CPF or an alphanumeric/numeric CNPJ (`IN RFB 2.229/2024`).
 */
export function normalizeTaxId(input: string): NormalizedTaxId | null {
  const stripped = input.replace(/[.\-/\s]/g, "");
  if (stripped.length === 11) {
    const cpf = normalizeCpf(stripped);
    return cpf ? { taxId: cpf, type: "cpf" } : null;
  }
  if (stripped.length === 14) {
    const cnpj = normalizeCnpj(stripped);
    return cnpj ? { taxId: cnpj, type: "cnpj" } : null;
  }
  return null;
}

export function maskTaxId(taxId: string, type: TaxIdType): string {
  if (type === "cpf" && taxId.length === 11) {
    return `${taxId.slice(0, 3)}.***.***-${taxId.slice(9, 11)}`;
  }
  if (type === "cnpj" && taxId.length === 14) {
    return `${taxId.slice(0, 2)}.***.***/****-${taxId.slice(12, 14)}`;
  }
  return "****";
}
