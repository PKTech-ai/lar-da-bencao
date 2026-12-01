import { describe, expect, it } from "vitest";
import { commonStart, guessAccount, guessPaymentMethod, historyKey, nameScore, nameTokens, genericPattern, ruleMatches, suggestedPattern } from "@/lib/extrato-conciliacao";

describe("conciliação pelo extrato", () => {
  it("adivinha a forma de pagamento pelo histórico do Banco do Brasil", () => {
    expect(guessPaymentMethod("Pix - Recebido 03/11 09:02 69865000253 KATIA DOS SANT")).toBe("PIX");
    expect(guessPaymentMethod("Pix - Enviado 03/11 15:23 ANGELICA COSTA DA SILVA")).toBe("PIX");
    expect(guessPaymentMethod("Tarifa Pix Recebido Tar. agrupadas - ocorrencia 30/10/2026")).toBe("Débito em Conta");
    expect(guessPaymentMethod("TED Transf.Eletr.Disponiv")).toBe("Transferência Bancária");
    expect(guessPaymentMethod("Pagamento de Boleto")).toBe("Boleto");
    expect(guessPaymentMethod("Lançamento qualquer")).toBe("Não informado");
  });

  it("sugere conta só para tarifa bancária de saída", () => {
    expect(guessAccount("Tarifa Pix Enviado Tar. agrupadas", -1000)).toBe("2.12.02");
    expect(guessAccount("Tarifa Pacote de Serviços", -3990)).toBe("2.12.01");
    expect(guessAccount("Pix - Enviado ANGELICA COSTA DA SILVA", -215500)).toBe("");
    expect(guessAccount("Tarifa estornada", 1000)).toBe("");
  });

  it("acha o trabalhador pelo nome cortado do Pix", () => {
    const tokens = nameTokens("Pix - Recebido 03/11 09:02 69865000253 KATIA DOS SANT");
    expect(tokens).toEqual(["KATIA", "SANT"]);
    expect(nameScore(tokens, "Kátia dos Santos Lima")).toBe(3);
    expect(nameScore(tokens, "Maria Santana")).toBe(1);
    expect(nameScore(tokens, "João Batista")).toBe(0);
    expect(nameScore(nameTokens("Pix - Recebido 31/10 14:40 71421602253 WAGNER COSTA D"), "Wagner da Costa Dias")).toBe(3);
  });

  it("acha o começo comum do lote e compara a regra sem acento nem maiúscula", () => {
    expect(commonStart(["Tarifa Pix Recebido Tar. agrupadas", "Tarifa Pix Enviado Tar. agrupadas", "TARIFA PIX Enviado"])).toBe("Tarifa Pix");
    expect(commonStart(["Pix - Recebido 03/11 KATIA", "Pix - Recebido 04/11 JOAO"])).toBe("Pix - Recebido");
    expect(commonStart(["Pix - Enviado A", "Pix - Recebido B"])).toBe("Pix");
    expect(commonStart(["Tarifa Pacote de Serviços Mensal"])).toBe("Tarifa Pacote de Serviços");
    expect(commonStart([])).toBe("");
    expect(historyKey("  Tarifa   PIX  Enviado ")).toBe("tarifa pix enviado");
    expect(historyKey("Manutenção")).toBe("manutencao");
    expect(ruleMatches(historyKey("Tarifa Pix"), "TARIFA PIX Recebido Tar. agrupadas")).toBe(true);
    expect(ruleMatches(historyKey("Tarifa Pix"), "Estorno Tarifa Pix")).toBe(false);
    expect(ruleMatches(historyKey("Manutencao de conta"), "Manutenção de Conta")).toBe(true);
    expect(ruleMatches("tar", "Tarifa")).toBe(false);
    // O que foi digitado na busca vira o começo da regra, em palavras inteiras, como está no extrato.
    expect(suggestedPattern(["Tarifa Pix Recebido Tar. agrupadas"], "tarifa pix")).toBe("Tarifa Pix");
    expect(suggestedPattern(["Tarifa Pix Recebido", "TARIFA PIX Enviado"], "tarifa pi")).toBe("Tarifa Pix");
    expect(suggestedPattern(["Tarifa Pix Recebido", "Tarifa Pix Enviado"], "recebido")).toBe("Tarifa Pix");
    expect(suggestedPattern(["Tarifa Pix Recebido", "Tarifa Pix Enviado"], "")).toBe("Tarifa Pix");
    // Regra que pegaria todo Pix ou transferência é proibida.
    expect(genericPattern("Pix - Enviado")).toBe(true);
    expect(genericPattern("Pix - Recebido 03/11")).toBe(true);
    expect(genericPattern("TED Transf.Eletr")).toBe(false);
    expect(genericPattern("TED Transf")).toBe(true);
    expect(genericPattern("Tarifa Pix")).toBe(false);
    expect(genericPattern("Pix - Enviado CEMIG")).toBe(false);
  });
});
