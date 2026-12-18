import { lookupCnpj } from "@/libs/server/cnpjLookup";

describe("lookupCnpj", () => {
  const originalFetch = global.fetch;
  const originalFallback = process.env.CNPJ_FALLBACK_URL_TEMPLATE;

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalFallback === undefined) {
      delete process.env.CNPJ_FALLBACK_URL_TEMPLATE;
    } else {
      process.env.CNPJ_FALLBACK_URL_TEMPLATE = originalFallback;
    }
    jest.restoreAllMocks();
  });

  it("parses an active company from BrasilAPI", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          razao_social: "ACME TECH LTDA",
          descricao_situacao_cadastral: "ATIVA",
        }),
        { status: 200 }
      )
    ) as typeof fetch;

    await expect(lookupCnpj("11222333000181")).resolves.toEqual({
      cnpj: "11222333000181",
      legalName: "ACME TECH LTDA",
      active: true,
    });
  });

  it("returns null on 404 for numeric CNPJ", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 404 })) as typeof fetch;
    await expect(lookupCnpj("11222333000181")).resolves.toBeNull();
  });

  it("uses fallback registry when alphanumeric CNPJ returns 400 on primary", async () => {
    process.env.CNPJ_FALLBACK_URL_TEMPLATE = "https://fallback.example/cnpj/{cnpj}";
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            nome: "ALFA INOVA LTDA",
            situacao: "ATIVA",
          }),
          { status: 200 }
        )
      ) as typeof fetch;

    await expect(lookupCnpj("12ABC34501DE35")).resolves.toEqual({
      cnpj: "12ABC34501DE35",
      legalName: "ALFA INOVA LTDA",
      active: true,
    });
    expect(global.fetch).toHaveBeenNthCalledWith(
      2,
      "https://fallback.example/cnpj/12ABC34501DE35",
      expect.any(Object)
    );
  });

  it("throws when alphanumeric CNPJ returns 400 on primary without fallback configured", async () => {
    delete process.env.CNPJ_FALLBACK_URL_TEMPLATE;
    global.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 400 })) as typeof fetch;

    await expect(lookupCnpj("12ABC34501DE35")).rejects.toThrow(
      "Primary CNPJ registry does not support alphanumeric CNPJ yet"
    );
  });
});
