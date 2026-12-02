import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Actor } from "@/lib/auth";
import { appendAudit } from "@/lib/audit";
import { query, transaction } from "@/lib/db";
import { serverEnv } from "@/lib/env";
import { AppError } from "@/lib/errors";
import { CONTRIBUTION_ACCOUNT, guessPaymentMethod } from "@/lib/extrato-conciliacao";
import { sha256hex } from "@/lib/ingressos/acesso";
import { COST_CENTERS } from "@/lib/resources/defs/tesouraria";
import {
  assertPostingAccount, auditLine, launchForLine, LINE_COLUMNS, linkContribution, monthSchema, naturesFor, requireTreasury, wrongSideMessage, type LineRow
} from "@/lib/treasury";
import { HAS_SUGGESTION, requireLaunch } from "@/lib/treasury-rules";

/**
 * Link para classificar o extrato do mês, para quem sabe o que é cada movimento (ex.: o administrativo), sem login:
 * quem tem o link entra direto, sem senha (o token é longo e aleatório; vale 7 dias e pode ser cancelado).
 * Pelo link aparecem só as linhas a conciliar sem lançamento igual, e a pessoa escolhe a conta do plano de contas
 * (ou "mensalidade de trabalhador", com o trabalhador e o mês) com uma observação. Nada é lançado: a Tesouraria
 * confere e lança (a mensalidade vai para a contribuição do trabalhador, na tela Contribuições).
 */

export const SHARE_DAYS = 7;
const MODULE = "Tesouraria";
const SECTION = "Extrato e Conciliação";
const NOT_FOUND = "Link não encontrado, vencido ou cancelado. Peça um link novo à Tesouraria.";
const brDate = (iso: string) => iso.split("-").reverse().join("/");

type ShareRow = { id: string; reference_month: string; recipient: string; expires_at: Date };
type SharedLine = {
  id: string; line_date: string; description: string; amount_cents: string; document: string;
  class_kind: "account" | "contribution" | null; class_account_code: string | null; class_note: string;
  class_worker_id: string | null; class_month: string | null;
};
type SharedAccount = { code: string; name: string; nature: string; account_group: string };
/** Pelo link vai só o nome de cada trabalhador ativo (sem valor combinado nem o que pagou). */
type SharedWorker = { id: string; full_name: string };

// ---------- Tesouraria: gerar, listar e cancelar ----------

const createSchema = z.object({
  month: monthSchema,
  recipient: z.string().trim().min(2, "Escreva o nome de quem vai classificar.").max(80, "O nome pode ter até 80 letras.")
});

/** Gera o link do mês. O banco guarda só o resumo do token; o link completo só aparece agora. */
export async function createShare(actor: Actor, body: unknown) {
  const input = createSchema.parse(body);
  await requireTreasury(actor, "update", "extrato");
  const token = randomBytes(24).toString("base64url");
  return transaction(async (client) => {
    // pin_hash fica vazio: o link não pede mais senha (a coluna continua, sem uso).
    const created = await client.query<{ id: string; expires_at: Date }>(
      `insert into app.bank_statement_shares (reference_month, recipient, token_hash, pin_hash, expires_at, created_by)
       values ($1, $2, $3, '', now() + make_interval(days => $4), $5) returning id, expires_at`,
      [input.month, input.recipient, sha256hex(token), SHARE_DAYS, actor.id]
    );
    const { id, expires_at } = created.rows[0];
    await appendAudit(actor, {
      category: "Inclusão", action: "Link de classificação do extrato criado", module: MODULE, section: SECTION,
      entityType: "tesouraria-extrato-link", entityId: id, details: `${input.month} · para ${input.recipient} · vale ${SHARE_DAYS} dias`
    }, client);
    return { id, url: new URL(`/classificar/${token}`, serverEnv().APP_URL).toString(), expires_at };
  });
}

export async function listShares(month: string) {
  monthSchema.parse(month);
  const result = await query(
    `select s.id, s.recipient, s.expires_at, s.revoked_at, s.revoke_reason, s.created_at,
            (s.revoked_at is null and s.expires_at > now()) as active,
            (select count(*)::int from app.bank_statement_lines l where l.classified_share = s.id) as classified
       from app.bank_statement_shares s where s.reference_month = $1 order by s.created_at desc`,
    [month]
  );
  return result.rows;
}

export async function revokeShare(actor: Actor, id: string) {
  z.string().uuid("Link inválido.").parse(id);
  await requireTreasury(actor, "update", "extrato");
  return transaction(async (client) => {
    const updated = await client.query<{ recipient: string; reference_month: string }>(
      `update app.bank_statement_shares set revoked_at = now(), revoked_by = $2, revoke_reason = 'cancelado pela Tesouraria'
        where id = $1 and revoked_at is null returning recipient, reference_month`,
      [id, actor.id]
    );
    if (!updated.rows[0]) throw new AppError("Este link já estava cancelado.", 409, "ALREADY_REVOKED");
    await appendAudit(actor, {
      category: "Edição", action: "Link de classificação do extrato cancelado", module: MODULE, section: SECTION,
      entityType: "tesouraria-extrato-link", entityId: id, details: `${updated.rows[0].reference_month} · para ${updated.rows[0].recipient}`
    }, client);
  });
}

// ---------- Pelo link: abrir e classificar ----------

async function activeShare(token: string, client?: Pick<PoolClient, "query">) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const sql = `select id, reference_month, recipient, expires_at from app.bank_statement_shares
                where token_hash = $1 and revoked_at is null and expires_at > now()`;
  const result = client ? await client.query<ShareRow>(sql, [sha256hex(token)]) : await query<ShareRow>(sql, [sha256hex(token)]);
  return result.rows[0] ?? null;
}

/** Para a página do link: mês e nome de quem recebeu, ou null se o link não vale. */
export async function sharePreview(token: string) {
  const share = await activeShare(token);
  return share ? { month: share.reference_month, recipient: share.recipient } : null;
}

/** O link vale (não venceu nem foi cancelado); senão, 404. Quem tem o link entra direto. */
export async function openShare(token: string) {
  const share = await activeShare(token);
  if (!share) throw new AppError(NOT_FOUND, 404, "NOT_FOUND");
  return share;
}

/**
 * O que a pessoa do link vê: as linhas a conciliar do mês sem lançamento igual, as contas que pode escolher e,
 * para a mensalidade, os nomes dos trabalhadores ativos.
 */
export async function sharedLines(share: ShareRow) {
  const [lines, accounts, workers] = await Promise.all([
    query<SharedLine>(
      `select l.id, to_char(l.line_date,'YYYY-MM-DD') as line_date, l.description, l.amount_cents::text, l.document,
              l.class_kind, l.class_account_code, l.class_note, l.class_worker_id, l.class_month
         from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id
        where s.reference_month = $1 and l.status = 'pending' and not ${HAS_SUGGESTION}
        order by l.line_date, l.id`,
      [share.reference_month]
    ),
    query<SharedAccount>(
      `select code, name, nature, account_group from app.financial_accounts
        where not is_parent and active and code <> $1 and nature in ('Receita', 'Despesa', 'Transferência') order by code`,
      [CONTRIBUTION_ACCOUNT]
    ),
    query<SharedWorker>("select id, full_name from app.workers where status = 'active' order by full_name")
  ]);
  return {
    month: share.reference_month, recipient: share.recipient, expires_at: share.expires_at,
    lines: lines.rows, accounts: accounts.rows, workers: workers.rows
  };
}

const classifySchema = z.object({
  line_id: z.string().uuid("Linha inválida."),
  kind: z.enum(["account", "contribution", ""]),
  account_code: z.string().trim().max(12).default(""),
  note: z.string().trim().max(300, "A observação pode ter até 300 letras.").default(""),
  // Mensalidade: de quem é e de que mês (sem mês, o da linha).
  worker_id: z.string().uuid("Trabalhador inválido.").or(z.literal("")).default(""),
  month: monthSchema.or(z.literal("")).default("")
});

/** Guarda a classificação de uma linha (ou apaga, com `kind` vazio e sem observação). Não lança nada. */
export async function classifyLine(share: ShareRow, body: unknown) {
  const input = classifySchema.parse(body);
  return transaction(async (client) => {
    const found = await client.query<LineRow>(
      `select ${LINE_COLUMNS} from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id where l.id = $1 for update of l`,
      [input.line_id]
    );
    const line = found.rows[0];
    if (!line || line.reference_month !== share.reference_month) throw new AppError("Linha não encontrada.", 404, "NOT_FOUND");
    if (line.status !== "pending") throw new AppError("Esta linha já foi conciliada pela Tesouraria. Recarregue a página.", 409, "ALREADY_DECIDED");
    const amount = Number(line.amount_cents);
    let what = "classificação apagada";
    let workerId: string | null = null;
    let month: string | null = null;
    if (input.kind === "contribution") {
      if (amount < 0) throw new AppError("Mensalidade de trabalhador é entrada, e esta linha é uma saída.");
      what = "mensalidade de trabalhador";
      if (input.worker_id) {
        const worker = await client.query<{ full_name: string }>("select full_name from app.workers where id = $1 and status = 'active'", [input.worker_id]);
        if (!worker.rows[0]) throw new AppError("Trabalhador não encontrado entre os ativos. Escolha de novo.", 404, "NOT_FOUND");
        workerId = input.worker_id;
        month = input.month || line.line_date.slice(0, 7);
        what = `mensalidade de ${worker.rows[0].full_name} (${month.split("-").reverse().join("/")})`;
      }
    } else if (input.kind === "account") {
      if (input.account_code === CONTRIBUTION_ACCOUNT) throw new AppError("Para mensalidade, escolha “Mensalidade de trabalhador”.");
      const account = await assertPostingAccount(client, input.account_code);
      if (!naturesFor(amount).includes(account.nature)) throw new AppError(wrongSideMessage(amount));
      what = `conta ${input.account_code} ${account.name}`;
    } else if (input.note) {
      what = "só observação";
    }
    const empty = !input.kind && !input.note;
    await client.query(
      `update app.bank_statement_lines
          set class_kind = $2, class_account_code = $3, class_note = $4, classified_at = $5::timestamptz,
              classified_share = $6, classified_name = $7, class_worker_id = $8, class_month = $9
        where id = $1`,
      [line.id, input.kind || null, input.kind === "account" ? input.account_code : null, input.note,
        empty ? null : new Date().toISOString(), empty ? null : share.id, empty ? "" : share.recipient, workerId, month]
    );
    await appendAudit(null, {
      category: "Edição", action: "Linha do extrato classificada pelo link", module: MODULE, section: SECTION,
      entityType: "tesouraria-extrato-linha", entityId: line.id,
      details: `${line.line_date} · ${line.description} · ${amount / 100} · ${what}${input.note ? ` · “${input.note}”` : ""} · por ${share.recipient} pelo link`
    }, client);
    return {
      class_kind: input.kind || null, class_account_code: input.kind === "account" ? input.account_code : null, class_note: input.note,
      class_worker_id: workerId, class_month: month
    };
  });
}

// ---------- Tesouraria: lançar as classificadas ----------

const launchSchema = z.object({
  line_ids: z.array(z.string().uuid()).min(1, "Nenhuma linha para lançar.").max(300, "Lance no máximo 300 linhas por vez."),
  centers: z.record(z.string(), z.enum(COST_CENTERS, { message: "Escolha o centro de custo de cada conta." })).default({})
});

/**
 * Lança as linhas classificadas: a com conta vira o seu lançamento (data, valor e documento da linha, origem Banco),
 * com a conta escolhida pelo link, o centro de custo escolhido aqui para cada conta e a forma adivinhada pelo
 * histórico (a observação de quem classificou entra na descrição); a mensalidade com trabalhador registra o
 * recebimento na contribuição dele no mês escolhido (ficha financeira, tela Contribuições) e concilia a linha com ela.
 * Tudo ou nada.
 */
export async function launchClassified(actor: Actor, body: unknown) {
  const input = launchSchema.parse(body);
  const ids = [...new Set(input.line_ids)];
  return transaction(async (client) => {
    type Row = LineRow & {
      class_kind: string | null; class_account_code: string | null; class_note: string; classified_name: string; classified_day: string | null;
      class_worker_id: string | null; class_month: string | null; has_suggestion: boolean;
    };
    const found = await client.query<Row>(
      `select ${LINE_COLUMNS}, l.class_kind, l.class_account_code, l.class_note, l.classified_name, l.class_worker_id, l.class_month,
              to_char(l.classified_at at time zone 'America/Manaus','YYYY-MM-DD') as classified_day, ${HAS_SUGGESTION} as has_suggestion
         from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id
        where l.id = any($1::uuid[]) order by l.line_date, l.id for update of l`,
      [ids]
    );
    if (found.rowCount !== ids.length) throw new AppError("Alguma linha não foi encontrada. Recarregue a página.", 404, "NOT_FOUND");
    // Lançamento novo pede a permissão de Lançamentos; mensalidade, a de Contribuições.
    if (found.rows.some((l) => l.class_kind !== "contribution")) await requireLaunch(actor);
    if (found.rows.some((l) => l.class_kind === "contribution")) await requireTreasury(actor, "update", "contribuicoes");
    let total = 0;
    let contributions = 0;
    for (const line of found.rows) {
      const where = `A linha de ${brDate(line.line_date)} (${line.description.slice(0, 50)})`;
      const by = line.classified_name || "link do extrato";
      if (line.status !== "pending") throw new AppError(`${where} já foi decidida. Recarregue a página.`, 409, "ALREADY_DECIDED");
      if (line.has_suggestion) throw new AppError(`${where} já tem lançamento com o mesmo valor. Concilie essa pela sugestão.`, 409, "HAS_SUGGESTION");
      if (line.class_kind === "contribution") {
        if (!line.class_worker_id || !line.class_month) throw new AppError(`${where} é mensalidade, mas falta escolher o trabalhador. Use “Vincular…” nela.`);
        const linked = await linkContribution(client, actor, line, line.class_worker_id, line.class_month);
        await auditLine(client, actor, line, "Conciliação de extrato bancário", `pela classificação de ${by} · com ${linked}`);
        total += Math.abs(Number(line.amount_cents));
        contributions += 1;
        continue;
      }
      if (line.class_kind !== "account" || !line.class_account_code) throw new AppError(`${where} não está classificada com uma conta.`);
      const center = input.centers[line.class_account_code];
      if (!center) throw new AppError(`Escolha o centro de custo da conta ${line.class_account_code}.`);
      const description = (line.class_note ? `${line.class_note} — ${line.description}` : line.description).slice(0, 250);
      const { account } = await launchForLine(client, actor, line, {
        account_code: line.class_account_code, description, cost_center: center, payment_method: guessPaymentMethod(line.description),
        notes: `Classificado por ${line.classified_name || "link do extrato"}${line.classified_day ? ` em ${brDate(line.classified_day)}` : ""} pelo link do extrato.`
      });
      await auditLine(client, actor, line, "Conciliação de extrato bancário",
        `pela classificação de ${by} · novo lançamento ${line.class_account_code} ${account.name}`);
      total += Math.abs(Number(line.amount_cents));
    }
    return { launched: found.rows.length, contributions, total_cents: total };
  });
}
