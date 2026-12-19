/**
 * Strips punctuation and validates CNPJ check digits, supporting both legacy
 * numeric and alphanumeric CNPJs (IN RFB 2.229/2024). Returns 14 uppercase
 * characters or null.
 */
export function normalizeCnpj(input: string): string | null {
  const cleaned = input.replace(/[.\-/\s]/g, "").toUpperCase();
  if (!/^[0-9A-Z]{12}[0-9]{2}$/.test(cleaned)) return null;
  if (/^(.)\1{13}$/.test(cleaned) || /^0{12}/.test(cleaned)) return null;

  const charValue = (ch: string) => ch.charCodeAt(0) - 48;

  const calc = (base: string, weights: number[]) => {
    const sum = weights.reduce((acc, w, i) => acc + charValue(base[i]) * w, 0);
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };

  const d1 = calc(cleaned, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = calc(cleaned, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);

  return d1 === Number(cleaned[12]) && d2 === Number(cleaned[13]) ? cleaned : null;
}
