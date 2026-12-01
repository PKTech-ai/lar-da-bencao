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

/** Histórico para comparar com a regra: sem acento, minúsculo, espaços simples. */
export function historyKey(text: string) {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** A regra vale para a linha cujo histórico começa com o início guardado (na mesma direção: entrada ou saída). */
export function ruleMatches(patternKey: string, description: string) {
  return patternKey.length >= 4 && historyKey(description).startsWith(patternKey);
}

/**
 * Início comum dos históricos do lote, em palavras (até 4), para sugerir a regra:
 * "Tarifa Pix Recebido…" e "Tarifa Pix Enviado…" sugerem "Tarifa Pix".
 */
export function commonStart(descriptions: readonly string[]) {
  if (!descriptions.length) return "";
  const words = descriptions.map((d) => d.trim().split(/\s+/));
  const first = words[0];
  let size = 0;
  while (size < Math.min(4, first.length) && words.every((w) => w[size] !== undefined && historyKey(w[size]) === historyKey(first[size]))) size += 1;
  const start = first.slice(0, size);
  while (start.length && !/[\p{L}\p{N}]/u.test(start[start.length - 1])) start.pop();
  return start.join(" ");
}

/** Palavras que todo Pix, transferência ou pagamento tem: uma regra só com elas pegaria todos (inclusive contribuições). */
const GENERIC_WORDS = new Set([
  "pix", "recebido", "recebida", "enviado", "enviada", "ted", "doc", "transf", "transferencia", "pagamento", "pagto", "pgto", "pag",
  "boleto", "titulo", "deposito", "dep", "credito", "debito", "cr", "db", "saque", "compra", "cartao", "online", "rem", "qr", "code",
  "de", "da", "do", "dos", "das", "em", "conta", "e"
]);

/** A regra seria genérica demais (ex.: "Pix - Enviado", "TED 03/11"): fica proibida. */
export function genericPattern(pattern: string) {
  const words = historyKey(pattern).split(/[^a-z0-9]+/).filter(Boolean);
  return words.length > 0 && words.every((word) => GENERIC_WORDS.has(word) || /^\d+$/.test(word));
}

/**
 * Começo de histórico sugerido para a regra: o que foi digitado na busca, quando todas as linhas começam com ele
 * ("tarifa pi" → "Tarifa Pix", em palavras inteiras e escrito como no extrato); senão, o começo comum das linhas.
 */
export function suggestedPattern(descriptions: readonly string[], search: string) {
  const typed = historyKey(search);
  if (descriptions.length && typed.length >= 4 && descriptions.every((d) => historyKey(d).startsWith(typed))) {
    return descriptions[0].trim().split(/\s+/).slice(0, typed.split(" ").length).join(" ");
  }
  return commonStart(descriptions);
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
