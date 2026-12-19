import { normalizeCnpj } from "@/utils/cnpj";

describe("normalizeCnpj", () => {
  it("accepts valid numeric CNPJs with or without punctuation", () => {
    expect(normalizeCnpj("11.222.333/0001-81")).toBe("11222333000181");
    expect(normalizeCnpj("11222333000181")).toBe("11222333000181");
    expect(normalizeCnpj(" 11.444.777/0001-61 ")).toBe("11444777000161");
  });

  it("accepts valid alphanumeric CNPJs (IN RFB 2.229/2024) and uppercases letters", () => {
    expect(normalizeCnpj("12.ABC.345/01DE-35")).toBe("12ABC34501DE35");
    expect(normalizeCnpj("12abc34501de35")).toBe("12ABC34501DE35");
  });

  it("rejects invalid check digits, wrong length, repeated chars, all-zero roots, and letters in DV", () => {
    expect(normalizeCnpj("12ABC34501DE36")).toBeNull();
    expect(normalizeCnpj("11222333000182")).toBeNull();
    expect(normalizeCnpj("00000000000000")).toBeNull();
    expect(normalizeCnpj("11111111111111")).toBeNull();
    expect(normalizeCnpj("00000000000001")).toBeNull();
    expect(normalizeCnpj("12ABC34501DEA5")).toBeNull();
    expect(normalizeCnpj("1234567890123")).toBeNull();
    expect(normalizeCnpj("")).toBeNull();
  });
});
