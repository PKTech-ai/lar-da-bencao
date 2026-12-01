import { describe, expect, it } from "vitest";
import { guessAccount, guessPaymentMethod, nameScore, nameTokens } from "@/lib/extrato-conciliacao";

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
});
