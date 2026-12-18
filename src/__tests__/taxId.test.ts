import { maskTaxId, normalizeCpf, normalizeTaxId } from "@/utils/taxId";

describe("taxId normalization & validation (DOM-ORG-01.4)", () => {
  it("validates valid CPFs and strips formatting", () => {
    expect(normalizeCpf("529.982.247-25")).toBe("52998224725");
    expect(normalizeTaxId("529.982.247-25")).toEqual({
      taxId: "52998224725",
      type: "cpf",
    });
  });

  it("rejects repeated-digit CPFs and bad check digits", () => {
    expect(normalizeCpf("111.111.111-11")).toBeNull();
    expect(normalizeCpf("529.982.247-26")).toBeNull();
    expect(normalizeTaxId("12345678900")).toBeNull();
  });

  it("validates numeric and alphanumeric CNPJs (IN RFB 2.229/2024)", () => {
    expect(normalizeTaxId("11.222.333/0001-81")).toEqual({
      taxId: "11222333000181",
      type: "cnpj",
    });

    // Compute a valid alphanumeric CNPJ fixture matching normalizeCnpj's charCodeAt(0) - 48 algorithm
    const base = "12ABC34501DE";
    const calc = (weights: number[]) => {
      const sum = weights.reduce((acc, w, i) => acc + (base.charCodeAt(i) - 48) * w, 0);
      const rest = sum % 11;
      return rest < 2 ? 0 : 11 - rest;
    };
    const d1 = calc([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const fullWithD1 = `${base}${d1}`;
    const d2Sum = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2].reduce(
      (acc, w, i) => acc + (fullWithD1.charCodeAt(i) - 48) * w,
      0
    );
    const d2Rest = d2Sum % 11;
    const d2 = d2Rest < 2 ? 0 : 11 - d2Rest;
    const validAlnum = `${base}${d1}${d2}`;

    expect(normalizeTaxId(validAlnum.toLowerCase())).toEqual({
      taxId: validAlnum,
      type: "cnpj",
    });
  });

  it("masks CPF and CNPJ safely for UI display", () => {
    expect(maskTaxId("52998224725", "cpf")).toBe("529.***.***-25");
    expect(maskTaxId("11222333000181", "cnpj")).toBe("11.***.***/****-81");
  });
});
