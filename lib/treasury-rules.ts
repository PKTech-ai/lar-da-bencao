import type { PoolClient } from "pg";
import { z } from "zod";
import type { Actor } from "@/lib/auth";
import { appendAudit } from "@/lib/audit";
import { dbPool, query, transaction } from "@/lib/db";
import { AppError, AuthorizationError } from "@/lib/errors";
import { CONTRIBUTION_ACCOUNT, genericPattern, historyKey, ruleMatches } from "@/lib/extrato-conciliacao";
import { COST_CENTERS, PAYMENT_METHODS } from "@/lib/resources/defs/tesouraria";
import {
  assertPostingAccount, auditLine, launchForLine, LINE_COLUMNS, monthSchema, monthStatus, naturesFor, reconcileCapabilities,
  requireTreasury, wrongSideMessage, type LineRow
} from "@/lib/treasury";

/**
 * Conciliação em lote e regras do extrato.
 * Lote: as linhas filtradas na tela viram, cada uma, um lançamento já conciliado com a conta escolhida.
 * Regra: "histórico que começa com 'Tarifa Pix' (saída) vai para a conta 2.12.02"; ao importar o extrato, as linhas
 * a conciliar que batem com uma regra entram lançadas e conciliadas sozinhas.
 * Linha que já tem um lançamento do mesmo valor (sugestão) fica de fora, para não lançar duas vezes.
 */

const MODULE = "Tesouraria";
type Direction = "in" | "out";
const directionOf = (amountCents: number): Direction => (amountCents > 0 ? "in" : "out");
/** Um valor de exemplo de cada direção, para reaproveitar as regras de natureza da conta. */
const SAMPLE_AMOUNT: Record<Direction, number> = { in: 1, out: -1 };
const brDate = (iso: string) => iso.split("-").reverse().join("/");

/** Já existe lançamento do banco com o mesmo valor, natureza certa e data próxima, ainda sem linha (é a sugestão da tela). */
export const HAS_SUGGESTION = `exists (
  select 1 from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code
   where e.archived_at is null and e.fund_source = 'Banco' and abs(e.amount_cents) = abs(l.amount_cents)
     and a.nature = any(case when l.amount_cents > 0 then array['Receita','Transferência'] else array['Despesa','Transferência'] end)
     and e.entry_date between l.line_date - 5 and l.line_date + 5
     and not exists (select 1 from app.bank_statement_lines x where x.entry_id = e.id and x.id <> l.id))`;

type RuleRow = { id: string; pattern: string; pattern_key: string; direction: Direction; account_code: string; cost_center: string; payment_method: string };

/** Regra e lote criam lançamentos: só quem concilia o extrato e pode lançar. */
export async function requireLaunch(actor: Actor) {
  await requireTreasury(actor, "update", "extrato");
  if (!(await reconcileCapabilities(actor)).launch) throw new AuthorizationError();
}

export async function listRules() {
  const result = await query(
    `select r.id, r.pattern, r.direction, r.account_code, a.name as account_name, r.cost_center, r.payment_method,
            (select count(*)::int from app.bank_statement_lines l where l.rule_id = r.id) as uses
       from app.bank_statement_rules r join app.financial_accounts a on a.code = r.account_code
      order by r.direction, r.pattern`
  );
  return result.rows;
}

const choiceSchema = z.object({
  account_code: z.string().trim().min(1, "Escolha a conta do plano de contas.").max(12),
  cost_center: z.enum(COST_CENTERS, { message: "Escolha o centro de custo." }),
  payment_method: z.enum(PAYMENT_METHODS, { message: "Escolha a forma de pagamento." })
});
const GENERIC_MESSAGE = "Esse começo vale para todo Pix, transferência ou pagamento: a regra lançaria todos na mesma conta. Use um começo mais específico (por exemplo, “Tarifa Pix”).";
const patternSchema = z.string().trim().max(120, "O início do histórico pode ter até 120 letras.")
  .refine((value) => historyKey(value).length >= 4, "O início do histórico precisa ter pelo menos 4 letras.")
  .refine((value) => !genericPattern(value), GENERIC_MESSAGE);
type Choice = z.infer<typeof choiceSchema>;

async function validChoice(client: PoolClient, direction: Direction, choice: Choice) {
  if (choice.account_code === CONTRIBUTION_ACCOUNT) {
    throw new AppError("Contribuição mensal de trabalhador não entra por regra nem por lote (ela já conta como receita do mês pela tela Contribuições).");
  }
  const account = await assertPostingAccount(client, choice.account_code);
  if (!naturesFor(SAMPLE_AMOUNT[direction]).includes(account.nature)) throw new AppError(wrongSideMessage(SAMPLE_AMOUNT[direction]));
  return account;
}

/** Grava a regra; o mesmo início de histórico na mesma direção atualiza a regra que já existe. */
async function writeRule(client: PoolClient, actor: Actor, rule: Choice & { id?: string; pattern: string; direction: Direction }) {
  const pattern = rule.pattern.trim().replace(/\s+/g, " ");
  const key = historyKey(pattern);
  const account = await validChoice(client, rule.direction, rule);
  const same = await client.query<{ id: string }>(
    "select id from app.bank_statement_rules where direction = $1 and pattern_key = $2 and ($3::uuid is null or id <> $3) for update",
    [rule.direction, key, rule.id ?? null]
  );
  if (rule.id && same.rowCount) throw new AppError("Já existe outra regra com esse início de histórico.", 409, "DUPLICATE");
  const target = rule.id ?? same.rows[0]?.id ?? null;
  let id: string;
  if (target) {
    const updated = await client.query<{ id: string }>(
      `update app.bank_statement_rules set pattern = $2, pattern_key = $3, account_code = $4, cost_center = $5, payment_method = $6,
              updated_by = $7, updated_at = now() where id = $1 returning id`,
      [target, pattern, key, rule.account_code, rule.cost_center, rule.payment_method, actor.id]
    );
    if (!updated.rowCount) throw new AppError("Regra não encontrada.", 404, "NOT_FOUND");
    id = target;
  } else {
    const inserted = await client.query<{ id: string }>(
      `insert into app.bank_statement_rules (pattern, pattern_key, direction, account_code, cost_center, payment_method, created_by, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$7) returning id`,
      [pattern, key, rule.direction, rule.account_code, rule.cost_center, rule.payment_method, actor.id]
    );
    id = inserted.rows[0].id;
  }
  await appendAudit(actor, {
    category: target ? "Edição" : "Inclusão", action: target ? "Regra do extrato alterada" : "Regra do extrato criada",
    module: MODULE, section: "Extrato e Conciliação", entityType: "tesouraria-extrato-regra", entityId: id,
    details: `${rule.direction === "in" ? "entrada" : "saída"} que começa com “${pattern}” → ${rule.account_code} ${account.name} · ${rule.cost_center} · ${rule.payment_method}`
  }, client);
  return { id, pattern, key, account };
}

const saveSchema = choiceSchema.extend({
  id: z.string().uuid().optional(),
  pattern: patternSchema,
  direction: z.enum(["in", "out"]).optional()
});

/** Cria ou muda uma regra (a direção de uma regra que já existe não muda). */
export async function saveRule(actor: Actor, body: unknown) {
  const input = saveSchema.parse(body);
  await requireLaunch(actor);
  return transaction(async (client) => {
    let direction = input.direction;
    if (input.id) {
      const current = await client.query<{ direction: Direction }>("select direction from app.bank_statement_rules where id = $1 for update", [input.id]);
      if (!current.rows[0]) throw new AppError("Regra não encontrada.", 404, "NOT_FOUND");
      direction = current.rows[0].direction;
    }
    if (!direction) throw new AppError("Diga se a regra vale para entradas ou saídas.");
    const saved = await writeRule(client, actor, { ...input, direction });
    return { id: saved.id };
  });
}

/** Apaga a regra. Lançamentos e conciliações que ela fez continuam (só perdem a marca da regra). */
export async function deleteRule(actor: Actor, id: string) {
  z.string().uuid("Regra inválida.").parse(id);
  await requireLaunch(actor);
  return transaction(async (client) => {
    const found = await client.query<{ pattern: string; direction: Direction; account_code: string }>(
      "select pattern, direction, account_code from app.bank_statement_rules where id = $1 for update", [id]
    );
    const rule = found.rows[0];
    if (!rule) throw new AppError("Regra não encontrada.", 404, "NOT_FOUND");
    await client.query("delete from app.bank_statement_rules where id = $1", [id]);
    await appendAudit(actor, {
      category: "Exclusão", action: "Regra do extrato apagada", module: MODULE, section: "Extrato e Conciliação",
      entityType: "tesouraria-extrato-regra", entityId: id,
      details: `${rule.direction === "in" ? "entrada" : "saída"} que começa com “${rule.pattern}” → ${rule.account_code}`
    }, client);
  });
}

/**
 * Aplica as regras às linhas a conciliar do mês (chamado ao importar o extrato e pelo botão da tela).
 * Não lança nada com o caixa do mês fechado, para linha que já tem lançamento do mesmo valor, nem sem permissão de lançar.
 * Uma linha que não pode ser lançada (conta inativa, por exemplo) fica a conciliar sem atrapalhar as outras.
 */
export async function applyStatementRules(actor: Actor, month: string) {
  monthSchema.parse(month);
  const empty = { applied: 0, skipped: 0, total_cents: 0, reason: "" };
  if (!(await reconcileCapabilities(actor)).launch) return { ...empty, reason: "permission" };
  const rules = (await query<RuleRow>(
    "select id, pattern, pattern_key, direction, account_code, cost_center, payment_method from app.bank_statement_rules order by char_length(pattern_key) desc"
  )).rows;
  if (!rules.length) return empty;
  if ((await monthStatus(dbPool(), month)) !== "Aberto") return { ...empty, reason: "closed" };
  return transaction(async (client) => {
    const lines = await client.query<LineRow & { has_suggestion: boolean }>(
      `select ${LINE_COLUMNS}, ${HAS_SUGGESTION} as has_suggestion
         from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id
        where s.reference_month = $1 and l.status = 'pending' order by l.line_date, l.id for update of l`,
      [month]
    );
    let applied = 0;
    let skipped = 0;
    let total = 0;
    for (const line of lines.rows) {
      const amount = Number(line.amount_cents);
      const rule = rules.find((r) => r.direction === directionOf(amount) && ruleMatches(r.pattern_key, line.description));
      if (!rule) continue;
      if (line.has_suggestion) { skipped += 1; continue; }
      await client.query("savepoint statement_rule");
      try {
        const { account } = await launchForLine(client, actor, line, {
          account_code: rule.account_code, description: line.description, cost_center: rule.cost_center, payment_method: rule.payment_method
        }, rule.id);
        await auditLine(client, actor, line, "Conciliação de extrato bancário", `pela regra “${rule.pattern}” · novo lançamento ${rule.account_code} ${account.name}`);
        await client.query("release savepoint statement_rule");
        applied += 1;
        total += Math.abs(amount);
      } catch {
        await client.query("rollback to savepoint statement_rule");
        skipped += 1;
      }
    }
    return { applied, skipped, total_cents: total, reason: "" };
  });
}

const batchSchema = z.object({
  line_ids: z.array(z.string().uuid()).min(1, "Nenhuma linha para lançar.").max(300, "Lance no máximo 300 linhas por vez."),
  entry: choiceSchema,
  rule: z.object({ pattern: patternSchema }).optional()
});

/**
 * Lote: cada linha escolhida vira o seu próprio lançamento (com a data, o valor e o histórico dela), já conciliado com
 * a conta, o centro de custo e a forma escolhidos. Tudo ou nada. Com `rule`, guarda a regra para os próximos extratos.
 */
export async function reconcileBatch(actor: Actor, body: unknown) {
  const input = batchSchema.parse(body);
  await requireLaunch(actor);
  const ids = [...new Set(input.line_ids)];
  return transaction(async (client) => {
    const found = await client.query<LineRow & { has_suggestion: boolean }>(
      `select ${LINE_COLUMNS}, ${HAS_SUGGESTION} as has_suggestion
         from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id
        where l.id = any($1::uuid[]) order by l.line_date, l.id for update of l`,
      [ids]
    );
    if (found.rowCount !== ids.length) throw new AppError("Alguma linha do lote não foi encontrada. Recarregue a página.", 404, "NOT_FOUND");
    const directions = new Set(found.rows.map((line) => directionOf(Number(line.amount_cents))));
    if (directions.size > 1) throw new AppError("O lote mistura entradas e saídas. No filtro da coluna Valor, escolha Entradas ou Saídas.");
    const direction = [...directions][0];
    const decided = found.rows.find((line) => line.status !== "pending");
    if (decided) throw new AppError(`A linha de ${brDate(decided.line_date)} (${decided.description.slice(0, 50)}) já foi decidida. Recarregue a página.`, 409, "ALREADY_DECIDED");
    const suggested = found.rows.find((line) => line.has_suggestion);
    if (suggested) {
      throw new AppError(`A linha de ${brDate(suggested.line_date)} (${suggested.description.slice(0, 50)}) já tem lançamento com o mesmo valor. Concilie essa pela sugestão.`, 409, "HAS_SUGGESTION");
    }
    const account = await validChoice(client, direction, input.entry);
    const rule = input.rule ? await writeRule(client, actor, { ...input.entry, pattern: input.rule.pattern, direction }) : null;
    let total = 0;
    let byRule = 0;
    for (const line of found.rows) {
      const tagged = rule && ruleMatches(rule.key, line.description) ? rule : null;
      await launchForLine(client, actor, line, { ...input.entry, description: line.description }, tagged?.id ?? null);
      await auditLine(client, actor, line, "Conciliação de extrato bancário",
        `em lote · novo lançamento ${input.entry.account_code} ${account.name}${tagged ? ` · regra “${tagged.pattern}”` : ""}`);
      total += Math.abs(Number(line.amount_cents));
      if (tagged) byRule += 1;
    }
    return { launched: found.rows.length, total_cents: total, account: `${input.entry.account_code} — ${account.name}`, rule: rule ? { pattern: rule.pattern, matched: byRule } : null };
  });
}
