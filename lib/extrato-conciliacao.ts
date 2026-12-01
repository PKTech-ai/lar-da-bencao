import { PAYMENT_METHODS } from "@/lib/resources/defs/tesouraria";

/**
 * Ajudas da conciliação pelo extrato, usadas na tela e no servidor (sem acesso a banco):
 * adivinhar a forma de pagamento e a conta pelo histórico, e ordenar trabalhadores pelo nome que o banco
 * escreve no Pix (cortado, em maiúsculas, sem acento: "KATIA DOS SANT").
 */

type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Conta da contribuição mensal: entra sozinha como receita pela tela Contribuições, nunca por lançamento. */
export const CONTRIBUTION_ACCOUNT = "1.01.01";

const plain = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();

/** Forma de pagamento provável da linha do extrato; quem concilia pode trocar. */
export function guessPaymentMethod(description: string): PaymentMethod {
  const text = plain(description);
  if (/TARIFA|\bTAR\b|CESTA|JUROS|\bIOF\b|ANUIDADE|MANUTENCAO DE CONTA/.test(text)) return "Débito em Conta";
  if (/\bPIX\b/.test(text)) return "PIX";
  if (/\bTED\b|\bDOC\b|TRANSF/.test(text)) return "Transferência Bancária";
  if (/BOLETO|TITULO|COBRANCA|CONVENIO/.test(text)) return "Boleto";
  if (/CARTAO|MAQUIN|CIELO|STONE|GETNET|PAGSEGURO|REDECARD/.test(text)) return "Cartão de Débito";
  if (/DEPOSITO|SAQUE/.test(text)) return "Dinheiro";
  return "Não informado";
}

/** Conta provável (só para tarifas bancárias, que são óbvias); nas demais quem concilia escolhe. */
export function guessAccount(description: string, amountCents: number) {
  if (amountCents >= 0) return "";
  const text = plain(description);
  if (/TARIFA|\bTAR\b/.test(text) && /\bPIX\b|MAQUIN/.test(text)) return "2.12.02";
  if (/TARIFA|\bTAR\b|CESTA|JUROS|\bIOF\b|ANUIDADE|MANUTENCAO DE CONTA/.test(text)) return "2.12.01";
  return "";
}

const NOT_NAME = new Set([
  "PIX", "RECEBIDO", "RECEBIDA", "ENVIADO", "ENVIADA", "TED", "DOC", "TRANSF", "TRANSFERENCIA", "PAGAMENTO", "PAGTO", "PGTO",
  "CREDITO", "DEBITO", "DEPOSITO", "ONLINE", "REM", "DEP", "CR", "DB", "DE", "DA", "DO", "DOS", "DAS", "E", "SALDO", "QR", "CODE"
]);

/** Palavras do histórico que podem ser o nome de quem pagou. */
export function nameTokens(description: string) {
  return plain(description).split(/[^A-Z]+/).filter((word) => word.length >= 2 && !NOT_NAME.has(word));
}

/**
 * Quanto o nome do trabalhador combina com o histórico: cada palavra do histórico que é uma palavra do nome
 * (ou o começo dela, porque o banco corta o nome) soma; acertar o primeiro nome vale mais.
 */
export function nameScore(tokens: readonly string[], fullName: string) {
  const words = plain(fullName).split(/[^A-Z]+/).filter(Boolean);
  let score = 0;
  tokens.forEach((token, index) => {
    if (words.some((word) => word === token || (token.length >= 3 && word.startsWith(token)))) score += index === 0 ? 2 : 1;
  });
  return score;
}
