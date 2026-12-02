import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Actor } from "@/lib/auth";
import { discard } from "@/lib/attachment-maintenance";
import { appendAudit } from "@/lib/audit";
import { dbPool, query, transaction } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { CONTRIBUTION_ACCOUNT, guessPaymentMethod } from "@/lib/extrato-conciliacao";
import { isRealDate, parsePdfStatement, readPdfItems } from "@/lib/extrato-pdf";
import { todayInSaoPaulo } from "@/lib/workers";
import { requireFlag } from "@/lib/feature-flags";
import { assertModule, hasModule, type PermissionAction } from "@/lib/permissions";
import { PAYMENT_METHODS as PAYMENT_METHOD_VALUES, treasuryEntries } from "@/lib/resources/defs/tesouraria";
import { insertRecord, requireResource, resourceCapabilities } from "@/lib/resources/server";

export const TREASURY_FLAG = "module_tesouraria";
const MODULE = "Tesouraria";
export const monthSchema = z.string().regex(/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/, "Mês inválido.");

export async function requireTreasury(actor: Actor, action: PermissionAction, module: string | readonly string[]) {
  await requireFlag(TREASURY_FLAG);
  await assertModule(actor, "tesouraria", module, action);
}

/** Situação do mês: o caixa fechado não aceita lançamento novo nem alteração. */
export async function monthStatus(client: Pick<PoolClient, "query">, month: string) {
  const result = await client.query<{ status: string }>("select status from app.treasury_months where reference_month = $1", [month]);
  return result.rows[0]?.status ?? "Aberto";
}

export async function assertMonthOpen(client: Pick<PoolClient, "query">, month: string) {
  const status = await monthStatus(client, month);
  if (status !== "Aberto") {
    throw new AppError(
      `O caixa de ${month.split("-").reverse().join("/")} está fechado e já foi liberado ao Conselho Fiscal. Reabra o mês para alterar lançamentos.`,
      409, "MONTH_CLOSED"
    );
  }
}

export async function assertPostingAccount(client: Pick<PoolClient, "query">, code: string) {
  const account = await client.query<{ is_parent: boolean; active: boolean; nature: string; name: string }>(
    "select is_parent, active, nature, name from app.financial_accounts where code = $1",
    [code]
  );
  const row = account.rows[0];
  if (!row) throw new AppError("Conta do plano de contas não encontrada.");
  if (row.is_parent) throw new AppError("Use uma conta analítica (o nível sintético não recebe lançamento).");
  if (!row.active) throw new AppError("Esta conta está inativa no plano de contas.");
  return row;
}

export async function listAccounts() {
  const result = await query("select code, name, nature, account_group, is_parent, active from app.financial_accounts order by code");
  return result.rows;
}

/** Resumo do mês: totais por natureza, grupo e centro de custo, com saldo anterior acumulado. */
export async function monthSummary(month: string) {
  monthSchema.parse(month);
  const first = `${month}-01`;
  const [totals, byGroup, byCenter, previous, statusRow, contributions] = await Promise.all([
    query<{ income: string; expense: string; transfers: string; entries: number }>(
      `select coalesce(sum(amount_cents) filter (where a.nature = 'Receita'), 0)::text as income,
              coalesce(sum(amount_cents) filter (where a.nature = 'Despesa'), 0)::text as expense,
              coalesce(sum(amount_cents) filter (where a.nature = 'Transferência'), 0)::text as transfers,
              count(*)::int as entries
         from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code
        where e.archived_at is null and e.entry_date >= $1::date and e.entry_date < ($1::date + interval '1 month')`,
      [first]
    ),
    query(
      `select a.nature, a.account_group, a.code, a.name, coalesce(sum(e.amount_cents), 0)::text as total, count(*)::int as entries
         from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code
        where e.archived_at is null and e.entry_date >= $1::date and e.entry_date < ($1::date + interval '1 month')
        group by 1, 2, 3, 4 order by a.code`,
      [first]
    ),
    query(
      `select e.cost_center, a.nature, coalesce(sum(e.amount_cents), 0)::text as total
         from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code
        where e.archived_at is null and e.entry_date >= $1::date and e.entry_date < ($1::date + interval '1 month')
        group by 1, 2 order by 1`,
      [first]
    ),
    query<{ balance: string }>(
      `select (coalesce((select sum(case when a.nature = 'Receita' then e.amount_cents when a.nature = 'Despesa' then -e.amount_cents else 0 end)
                          from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code
                         where e.archived_at is null and e.entry_date < $1::date), 0)
            + coalesce((select sum(c.paid_cents) from app.treasury_contributions c where c.reference_month < to_char($1::date, 'YYYY-MM')), 0))::text as balance`,
      [first]
    ),
    query("select * from app.treasury_months where reference_month = $1", [month]),
    query<{ total: string; count: number; expected: string; paid_count: number }>(
      `select coalesce(sum(paid_cents), 0)::text as total, count(*)::int as count,
              coalesce(sum(expected_cents), 0)::text as expected,
              count(*) filter (where paid_cents > 0)::int as paid_count
         from app.treasury_contributions where reference_month = $1`,
      [month]
    )
  ]);
  // A contribuição recebida entra como receita do mês (conta 1.01.01), sem lançamento manual — regra do mock.
  const contributionsPaid = Number(contributions.rows[0].total);
  const income = Number(totals.rows[0].income) + contributionsPaid;
  const expense = Number(totals.rows[0].expense);
  const opening = Number(previous.rows[0].balance);
  return {
    month,
    status: (statusRow.rows[0]?.status as string) ?? "Aberto",
    monthRecord: statusRow.rows[0] ?? null,
    totals: { income, expense, transfers: Number(totals.rows[0].transfers), entries: totals.rows[0].entries, opening, closing: opening + income - expense },
    byGroup: contributionsPaid
      ? [{ nature: "Receita", account_group: "Contribuições", code: "1.01.01", name: "Contribuição Mensal (automático)", total: String(contributionsPaid), entries: contributions.rows[0].paid_count }, ...byGroup.rows]
      : byGroup.rows,
    byCenter: contributionsPaid
      ? [{ cost_center: "Institucional / Administração", nature: "Receita", total: String(contributionsPaid) }, ...byCenter.rows]
      : byCenter.rows,
    contributions: {
      total: contributionsPaid, count: contributions.rows[0].count,
      expected: Number(contributions.rows[0].expected), paidCount: contributions.rows[0].paid_count
    }
  };
}

const closeSchema = z.object({ month: monthSchema, action: z.enum(["close", "reopen"]), notes: z.string().trim().max(2000).optional().default("") });

/**
 * Fecha ou reabre o mês (regra do mock v215):
 * fechar libera o relatório ao Conselho Fiscal na mesma hora; reabrir só é possível enquanto o
 * Conselho não decidiu, e tira o relatório da análise — o parecer em andamento vai para o histórico.
 */
export async function changeMonthStatus(actor: Actor, body: unknown) {
  const input = closeSchema.parse(body);
  const summary = await monthSummary(input.month);
  return transaction(async (client) => {
    const current = await monthStatus(client, input.month);
    const next = input.action === "close" ? "Fechado" : "Aberto";
    if (input.action === "close" && current !== "Aberto") throw new AppError("Este mês já foi fechado.", 409, "ALREADY_CLOSED");
    if (input.action === "reopen") {
      if (current === "Aberto") throw new AppError("Este mês já está aberto.", 409, "ALREADY_OPEN");
      if (input.notes.trim().length < 3) throw new AppError("Informe o motivo da reabertura do caixa.");
      const decided = await client.query<{ status: string; locked_at: string | null }>(
        "select status, locked_at from app.fiscal_reviews where reference_month = $1 and archived_at is null",
        [input.month]
      );
      const review = decided.rows[0];
      if (review?.locked_at) throw new AppError("Esta competência já foi arquivada após decisão do Conselho Fiscal e não pode ser reaberta.", 409, "COUNCIL_ARCHIVED");
      if (review && ["Deferido", "Indeferido"].includes(review.status)) {
        throw new AppError("Esta competência já recebeu decisão do Conselho Fiscal. Para preservar o histórico, o caixa não pode ser reaberto.", 409, "COUNCIL_DECIDED");
      }
    }
    // Parecer ainda em análise sai da pauta do Conselho quando o caixa muda de situação.
    const pulled = await client.query<{ id: string }>(
      `update app.fiscal_reviews set archived_at = now(), archived_by = $2,
              archive_reason = 'Caixa da competência reaberto ou fechado novamente pela Tesouraria.', version = version + 1
        where reference_month = $1 and archived_at is null and status = 'Em análise' returning id`,
      [input.month, actor.id]
    );
    await client.query(
      `insert into app.treasury_months (reference_month, status, opening_cents, closing_cents, income_cents, expense_cents, notes,
                                        closed_by, closed_at, released_by, released_at, reopened_at, reopen_reason)
       values ($1, $2, $3, $4, $5, $6, $7,
               case when $2 = 'Fechado' then $8::uuid end, case when $2 = 'Fechado' then now() end,
               case when $2 = 'Fechado' then $8::uuid end, case when $2 = 'Fechado' then now() end,
               case when $2 = 'Aberto' then now() end, case when $2 = 'Aberto' then $7 else '' end)
       on conflict (reference_month) do update set status = excluded.status, opening_cents = excluded.opening_cents, closing_cents = excluded.closing_cents,
            income_cents = excluded.income_cents, expense_cents = excluded.expense_cents,
            notes = case when excluded.notes = '' then app.treasury_months.notes else excluded.notes end,
            closed_by = excluded.closed_by, closed_at = excluded.closed_at,
            released_by = excluded.released_by, released_at = excluded.released_at,
            reopened_at = excluded.reopened_at, reopen_reason = excluded.reopen_reason,
            version = app.treasury_months.version + 1`,
      [input.month, next, summary.totals.opening, summary.totals.closing, summary.totals.income, summary.totals.expense, input.notes, actor.id]
    );
    await appendAudit(actor, {
      category: "Edição",
      action: input.action === "close" ? "Fechamento do caixa mensal e liberação ao Conselho Fiscal" : "Reabertura do caixa mensal",
      module: MODULE, section: "Caixa Mensal", entityType: "tesouraria-mes", entityId: input.month,
      details: `${input.month} · entradas ${summary.totals.income / 100} · saídas ${summary.totals.expense / 100} · saldo ${summary.totals.closing / 100}`
        + `${input.notes ? ` · ${input.notes}` : ""}${pulled.rowCount ? " · parecer em análise retirado da pauta" : ""}`,
      before: { status: current }, after: { status: next }
    }, client);
    return { status: next, pulledReview: Boolean(pulled.rowCount) };
  });
}

/** Arquiva a decisão do Conselho Fiscal: trava alterações e impede reabrir o caixa. */
export async function lockFiscalReview(actor: Actor, id: string) {
  return transaction(async (client) => {
    const found = await client.query<{ reference_month: string; status: string; locked_at: string | null }>(
      "select reference_month, status, locked_at from app.fiscal_reviews where id = $1 and archived_at is null for update",
      [id]
    );
    const review = found.rows[0];
    if (!review) throw new AppError("Parecer não encontrado.", 404, "NOT_FOUND");
    if (review.locked_at) throw new AppError("Esta decisão já está arquivada.", 409, "ALREADY_ARCHIVED");
    if (!["Deferido", "Indeferido"].includes(review.status)) throw new AppError("Registre a decisão (deferido ou indeferido) antes de arquivar.", 409, "NOT_DECIDED");
    await client.query("update app.fiscal_reviews set locked_at = now(), locked_by = $2, version = version + 1 where id = $1", [id, actor.id]);
    await appendAudit(actor, {
      category: "Edição", action: "Decisão do Conselho Fiscal arquivada", module: "Conselho Fiscal", section: "Análise mensal",
      entityType: "conselho-analises", entityId: id, details: `${review.reference_month} · ${review.status}`
    }, client);
  });
}

/**
 * Grade do mês: todo trabalhador ativo aparece, com o valor combinado na ficha e o que já entrou.
 * (No mock, a grade nasce dos trabalhadores aprovados e ativos.)
 */
export async function contributionsForMonth(month: string) {
  monthSchema.parse(month);
  const result = await query(
    `select w.id as worker_id, w.full_name, w.contribution_cents::text as ficha_cents, w.contribution_due_day,
            c.id, coalesce(c.expected_cents, w.contribution_cents)::text as expected_cents,
            coalesce(c.paid_cents, 0)::text as paid_cents, to_char(c.paid_date,'YYYY-MM-DD') as paid_date,
            c.payment_method, c.reference, c.notes, coalesce(c.version, 0) as version
       from app.workers w
       left join app.treasury_contributions c on c.worker_id = w.id and c.reference_month = $1
      where w.status = 'active'
      order by w.full_name`,
    [month]
  );
  return { month, status: await monthStatus(dbPool(), month), rows: result.rows };
}

export const contributionSchema = z.object({
  reference_month: monthSchema,
  worker_id: z.string().uuid(),
  expected_cents: z.number().int().min(0).max(99_999_999_999),
  paid_cents: z.number().int().min(0).max(99_999_999_999),
  paid_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal("")),
  payment_method: z.enum(PAYMENT_METHOD_VALUES).optional().or(z.literal("")),
  reference: z.string().trim().max(120).optional().default(""),
  notes: z.string().trim().max(1000).optional().default("")
});

/** Registra (ou corrige) o recebimento da contribuição de uma pessoa no mês. */
export async function saveContribution(actor: Actor, body: unknown) {
  const input = contributionSchema.parse(body);
  return transaction((client) => writeContribution(client, actor, input));
}

async function writeContribution(client: PoolClient, actor: Actor, input: z.infer<typeof contributionSchema>) {
  const today = todayInSaoPaulo();
  if (input.paid_cents > 0) {
    if (!input.paid_date || input.paid_date > today) throw new AppError("Informe a data do recebimento, até hoje.");
    if (!input.payment_method) throw new AppError("Informe a forma de recebimento.");
  }
  await assertMonthOpen(client, input.reference_month);
  const worker = await client.query<{ full_name: string; status: string }>(
    "select full_name, status from app.workers where id = $1", [input.worker_id]
  );
  if (!worker.rows[0]) throw new AppError("Trabalhador não encontrado.", 404, "NOT_FOUND");
  if (worker.rows[0].status !== "active") throw new AppError("Só trabalhador ativo entra na grade de contribuições.");
  const before = await client.query<{ paid_cents: string; line_date: string | null }>(
    `select c.paid_cents::text,
            (select to_char(l.line_date,'DD/MM/YYYY') from app.bank_statement_lines l where l.contribution_id = c.id limit 1) as line_date
       from app.treasury_contributions c where c.reference_month = $1 and c.worker_id = $2 for update`,
    [input.reference_month, input.worker_id]
  );
  // Conciliada com o extrato, o valor recebido só muda depois de desfazer a conciliação (senão a linha mentiria).
  const linkedOn = before.rows[0]?.line_date;
  if (linkedOn && Number(before.rows[0].paid_cents) !== input.paid_cents) {
    throw new AppError(`Esta contribuição está conciliada com a linha do extrato de ${linkedOn}. Desfaça a conciliação no Extrato Bancário antes de mudar o valor recebido.`, 409, "RECONCILED");
  }
  await client.query(
    `insert into app.treasury_contributions (reference_month, worker_id, expected_cents, paid_cents, paid_date, payment_method, reference, notes, created_by, updated_by)
     values ($1,$2,$3,$4,nullif($5,'')::date,nullif($6,''),$7,$8,$9,$9)
     on conflict (reference_month, worker_id) do update set expected_cents = excluded.expected_cents, paid_cents = excluded.paid_cents,
          paid_date = excluded.paid_date, payment_method = excluded.payment_method, reference = excluded.reference,
          notes = excluded.notes, updated_by = excluded.updated_by, updated_at = now(), version = app.treasury_contributions.version + 1`,
    [input.reference_month, input.worker_id, input.expected_cents, input.paid_cents, input.paid_date ?? "", input.payment_method ?? "",
      input.reference, input.notes, actor.id]
  );
  await appendAudit(actor, {
    category: before.rowCount ? "Edição" : "Inclusão",
    action: input.paid_cents > 0 ? "Contribuição recebida" : "Contribuição sem recebimento no mês",
    module: MODULE, section: "Contribuições", entityType: "tesouraria-contribuicao", entityId: `${input.reference_month}:${input.worker_id}`,
    details: `${worker.rows[0].full_name} · ${input.reference_month} · combinado ${input.expected_cents / 100} · recebido ${input.paid_cents / 100}`,
    before: before.rowCount ? { paid_cents: Number(before.rows[0].paid_cents) } : null,
    after: { paid_cents: input.paid_cents, paid_date: input.paid_date || null, payment_method: input.payment_method || null }
  }, client);
}

// --------------------------------------------------- Extrato bancário

export type StatementLine = { line_date: string; description: string; amount_cents: number; document: string };

const money = (value: string) => {
  const normalized = value.trim().replace(/\s/g, "").replace("R$", "");
  const negative = /^-/.test(normalized) || /\)$/.test(normalized);
  const digits = normalized.replace(/[^\d,.-]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".");
  const cents = Math.round(Number(digits.replace("-", "")) * 100);
  if (!/\d/.test(digits) || !Number.isFinite(cents)) throw new AppError("Valor inválido no extrato.");
  return negative ? -cents : cents;
};

/** AAAA-MM-DD que existe no calendário. */
const realIsoDate = (iso: string) => {
  const [year, month, day] = iso.split("-").map(Number);
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) && isRealDate(year, month, day);
};

const isoFrom = (value: string) => {
  const digits = value.trim();
  const iso = /^\d{8}/.test(digits) ? `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`
    : digits.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/)?.slice(1).reverse().join("-")
      ?? (/^\d{4}-\d{2}-\d{2}/.test(digits) ? digits.slice(0, 10) : null);
  if (!iso || !realIsoDate(iso)) throw new AppError(`Data inválida no extrato: “${digits.slice(0, 20)}”.`);
  return iso;
};

/** Lê um extrato OFX (tags STMTTRN) ou CSV com data, descrição e valor. O PDF fica em lib/extrato-pdf. */
export function parseStatement(text: string, format: "OFX" | "CSV"): StatementLine[] {
  if (format === "OFX") {
    return [...text.matchAll(/<STMTTRN>([\s\S]*?)<\/STMTTRN>/gi)].map((match) => {
      const field = (tag: string) => (match[1].match(new RegExp(`<${tag}>([^<\\r\\n]*)`, "i"))?.[1] ?? "").trim();
      return {
        line_date: isoFrom(field("DTPOSTED")),
        description: (field("MEMO") || field("NAME")).slice(0, 300),
        amount_cents: money(field("TRNAMT")),
        document: (field("FITID") || field("CHECKNUM")).slice(0, 120)
      };
    });
  }
  const rows = text.split(/\r?\n/).filter((line) => line.trim());
  const separator = (rows[0].match(/;/g)?.length ?? 0) >= (rows[0].match(/,/g)?.length ?? 0) ? ";" : ",";
  const cells = (line: string) => line.split(separator).map((cell) => cell.trim().replace(/^"|"$/g, ""));
  const header = cells(rows[0]).map((cell) => cell.toLowerCase());
  const hasHeader = header.some((cell) => cell.includes("data")) && header.some((cell) => cell.includes("valor"));
  const index = {
    date: hasHeader ? header.findIndex((c) => c.includes("data")) : 0,
    description: hasHeader ? header.findIndex((c) => c.includes("hist") || c.includes("descri")) : 1,
    amount: hasHeader ? header.findIndex((c) => c.includes("valor")) : 2,
    document: hasHeader ? header.findIndex((c) => c.includes("doc")) : -1
  };
  return rows.slice(hasHeader ? 1 : 0).map((line) => {
    const cell = cells(line);
    return {
      line_date: isoFrom(cell[index.date] ?? ""),
      description: (cell[index.description] ?? "").slice(0, 300),
      amount_cents: money(cell[index.amount] ?? "0"),
      document: index.document >= 0 ? (cell[index.document] ?? "").slice(0, 120) : ""
    };
  });
}

export const importSchema = z.object({
  reference_month: monthSchema,
  filename: z.string().trim().min(1).max(240),
  format: z.enum(["OFX", "CSV", "PDF"]),
  content: z.string().min(1).max(4_000_000)
});

export function lineFingerprint(month: string, line: StatementLine) {
  return createHash("sha256").update(`${month}|${line.line_date}|${line.amount_cents}|${line.description}|${line.document}`).digest("hex");
}

/** Importa o extrato do mês; linhas repetidas (mesmo dia, valor e histórico) não entram duas vezes. */
export async function importStatement(actor: Actor, body: unknown) {
  const input = importSchema.parse(body);
  const lines = input.format === "PDF" ? parsePdfStatement(await readPdfItems(input.content)) : parseStatement(input.content, input.format);
  if (!lines.length) throw new AppError("Nenhum lançamento foi encontrado no arquivo.");
  const badDate = lines.find((line) => !realIsoDate(line.line_date));
  if (badDate) throw new AppError(`O arquivo tem uma linha com data inválida (“${badDate.line_date}”, ${badDate.description.slice(0, 60) || "sem histórico"}). Nada foi importado.`);
  const outside = lines.filter((line) => !line.line_date.startsWith(input.reference_month));
  if (outside.length === lines.length) throw new AppError("As datas do arquivo não pertencem ao mês selecionado.");
  return transaction(async (client) => {
    // O histórico do PDF é escrito diferente do OFX: as mesmas linhas não seriam reconhecidas como repetidas.
    const otherFormat = await client.query(
      "select 1 from app.bank_statements where reference_month = $1 and (format = 'PDF') <> ($2::text = 'PDF') limit 1",
      [input.reference_month, input.format]
    );
    if (otherFormat.rowCount) throw new AppError("Este mês já tem extrato importado em outro formato. Importar de novo duplicaria as linhas.");
    const statement = await client.query<{ id: string }>(
      "insert into app.bank_statements (reference_month, filename, format, line_count, imported_by) values ($1,$2,$3,$4,$5) returning id",
      [input.reference_month, input.filename, input.format, lines.length, actor.id]
    );
    let imported = 0;
    let repeated = 0;
    for (const line of lines) {
      const result = await client.query(
        `insert into app.bank_statement_lines (statement_id, line_date, description, amount_cents, document, fingerprint)
         values ($1,$2,$3,$4,$5,$6) on conflict (fingerprint) do nothing`,
        [statement.rows[0].id, line.line_date, line.description, line.amount_cents, line.document, lineFingerprint(input.reference_month, line)]
      );
      if (result.rowCount) imported += 1; else repeated += 1;
    }
    await appendAudit(actor, {
      category: "Inclusão", action: "Importação de extrato bancário", module: MODULE, section: "Extrato e Conciliação",
      entityType: "tesouraria-extrato", entityId: statement.rows[0].id,
      details: `${input.filename} · ${input.reference_month} · ${imported} linha(s) importada(s) · ${repeated} repetida(s) · ${outside.length} fora do mês`
    }, client);
    return { id: statement.rows[0].id, imported, repeated, outside: outside.length };
  });
}

/**
 * Exclui o extrato importado do mês (todos os arquivos, linhas e o arquivo original anexado) para importar
 * de novo. Os lançamentos do caixa não mudam; só a conciliação das linhas se perde. Caixa fechado não deixa.
 */
export async function deleteStatement(actor: Actor, month: string) {
  monthSchema.parse(month);
  return transaction(async (client) => {
    const statements = await client.query<{ id: string; filename: string }>(
      "select id, filename from app.bank_statements where reference_month = $1 order by imported_at for update",
      [month]
    );
    if (!statements.rowCount) throw new AppError("Nenhum extrato importado para este mês.", 404, "NOT_FOUND");
    if (await monthStatus(client, month) !== "Aberto") {
      throw new AppError(
        `O caixa de ${month.split("-").reverse().join("/")} está fechado e já foi liberado ao Conselho Fiscal. Reabra o caixa do mês para excluir o extrato.`,
        409, "MONTH_CLOSED"
      );
    }
    const ids = statements.rows.map((row) => row.id);
    const counts = await client.query<{ lines: number; matched: number; ignored: number }>(
      `select count(*)::int as lines, count(*) filter (where status = 'matched')::int as matched, count(*) filter (where status = 'ignored')::int as ignored
         from app.bank_statement_lines where statement_id = any($1::uuid[])`,
      [ids]
    );
    const { lines, matched, ignored } = counts.rows[0];
    await client.query("delete from app.bank_statement_lines where statement_id = any($1::uuid[])", [ids]);
    // O arquivo original fica anexado ao extrato (owner_type bank_statement); o binário sai e o registro fica para auditoria.
    const files = await client.query<{ id: string }>(
      "select id from app.attachments where owner_type = 'bank_statement' and owner_id = any($1::text[]) and status <> 'deleted' for update",
      [ids]
    );
    await discard(client, files.rows.map((row) => row.id));
    await client.query("delete from app.bank_statements where id = any($1::uuid[])", [ids]);
    const filenames = [...new Set(statements.rows.map((row) => row.filename))];
    await appendAudit(actor, {
      category: "Exclusão", action: "Exclusão de extrato bancário", module: MODULE, section: "Extrato e Conciliação",
      entityType: "tesouraria-extrato", entityId: ids[0],
      details: `${month} · ${filenames.join(", ")} · ${lines} linha(s) excluída(s) · ${matched} conciliada(s) · ${ignored} fora da conciliação`
    }, client);
    return { lines, matched, ignored, files: filenames };
  });
}

/** Entrada do banco concilia com receita; saída, com despesa; a movimentação financeira serve aos dois lados. */
export const naturesFor = (amountCents: number) => (amountCents > 0 ? ["Receita", "Transferência"] : ["Despesa", "Transferência"]);
export const wrongSideMessage = (amountCents: number) => (amountCents > 0
  ? "Entrada do banco concilia com receita (ou movimentação financeira), não com despesa."
  : "Saída do banco concilia com despesa (ou movimentação financeira), não com receita.");

/** Linhas do extrato do mês com sugestão de conciliação (mesmo valor e data próxima) e o que cada uma já concilia. */
export async function statementLines(month: string) {
  monthSchema.parse(month);
  const lines = await query(
    `select l.id, to_char(l.line_date,'YYYY-MM-DD') as line_date, l.description, l.amount_cents::text, l.document, l.status, l.entry_id,
            l.contribution_id, l.reason, s.filename, s.format, rr.pattern as rule_pattern,
            l.class_kind, l.class_account_code, ca.name as class_account_name, l.class_note, l.classified_name,
            l.class_worker_id, cw.full_name as class_worker_name, l.class_month,
            to_char(l.classified_at at time zone 'America/Manaus', 'YYYY-MM-DD') as classified_day,
            case when le.id is not null then jsonb_build_object('kind', 'entry', 'date', to_char(le.entry_date,'YYYY-MM-DD'), 'description', le.description,
                                                                'account', la.code || ' — ' || la.name)
                 when lc.id is not null then jsonb_build_object('kind', 'contribution', 'worker', lw.full_name, 'month', lc.reference_month)
            end as linked,
            (select jsonb_agg(jsonb_build_object('id', e.id, 'entry_date', to_char(e.entry_date,'YYYY-MM-DD'), 'description', e.description, 'amount_cents', e.amount_cents::text, 'nature', a.nature)
                              order by abs(e.entry_date - l.line_date))
               from app.treasury_entries e
               join app.financial_accounts a on a.code = e.account_code
              where e.archived_at is null and e.fund_source = 'Banco'
                and abs(e.amount_cents) = abs(l.amount_cents)
                and a.nature = any(case when l.amount_cents > 0 then array['Receita','Transferência'] else array['Despesa','Transferência'] end)
                and e.entry_date between l.line_date - 5 and l.line_date + 5
                and not exists (select 1 from app.bank_statement_lines x where x.entry_id = e.id and x.id <> l.id)) as suggestions
       from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id
       left join app.treasury_entries le on le.id = l.entry_id
       left join app.financial_accounts la on la.code = le.account_code
       left join app.treasury_contributions lc on lc.id = l.contribution_id
       left join app.workers lw on lw.id = lc.worker_id
       left join app.bank_statement_rules rr on rr.id = l.rule_id
       left join app.financial_accounts ca on ca.code = l.class_account_code
       left join app.workers cw on cw.id = l.class_worker_id
      where s.reference_month = $1 order by l.line_date, l.id`,
    [month]
  );
  return lines.rows;
}

/** O que esta pessoa pode fazer na conciliação (a tela esconde o que ela não pode). */
export async function reconcileCapabilities(actor: Actor) {
  const [reconcile, launch, contribution] = await Promise.all([
    hasModule(actor, "tesouraria", "extrato", "update"),
    resourceCapabilities(actor, treasuryEntries).then((c) => c.create),
    hasModule(actor, "tesouraria", "contribuicoes", "update")
  ]);
  return { reconcile, launch: reconcile && launch, contribution: reconcile && contribution };
}

export type LineRow = { id: string; line_date: string; description: string; amount_cents: string; document: string; status: string; reference_month: string };
/** Colunas de `LineRow` (com `l` = bank_statement_lines e `s` = bank_statements). */
export const LINE_COLUMNS = "l.id, to_char(l.line_date,'YYYY-MM-DD') as line_date, l.description, l.amount_cents::text, l.document, l.status, s.reference_month";
export type EntryChoice = { account_code: string; description: string; cost_center: string; payment_method: string; notes?: string };

/**
 * Cria o lançamento da linha do extrato (data, valor e documento da linha, origem Banco) e concilia a linha com ele.
 * Passa pelas mesmas regras do cadastro de Lançamentos (conta analítica ativa, caixa do mês aberto) e grava no Dedo-duro.
 * Serve ao "Lançar … nova", ao lote e às regras automáticas (`ruleId` guarda a regra que conciliou).
 */
export async function launchForLine(client: PoolClient, actor: Actor, line: LineRow, entry: EntryChoice, ruleId: string | null = null) {
  const amount = Number(line.amount_cents);
  if (!entry.account_code || !entry.description || !entry.cost_center || !entry.payment_method) {
    throw new AppError("Preencha a conta, a descrição, o centro de custo e a forma de pagamento.");
  }
  if (entry.account_code === CONTRIBUTION_ACCOUNT) {
    throw new AppError("Contribuição mensal de trabalhador entra pela opção Contribuição (ela já conta como receita do mês). Lançar aqui contaria duas vezes.");
  }
  const account = await assertPostingAccount(client, entry.account_code);
  if (!naturesFor(amount).includes(account.nature)) throw new AppError(wrongSideMessage(amount));
  const entryId = await insertRecord(client, treasuryEntries, actor, {
    entry_date: line.line_date, account_code: entry.account_code, description: entry.description.slice(0, 250), amount_cents: Math.abs(amount),
    cost_center: entry.cost_center, payment_method: entry.payment_method, fund_source: "Banco",
    reference: line.document.slice(0, 120), notes: entry.notes ?? ""
  });
  await client.query(
    "update app.bank_statement_lines set status = 'matched', entry_id = $2, contribution_id = null, rule_id = $3, decided_by = $4, decided_at = now(), reason = '' where id = $1",
    [line.id, entryId, ruleId, actor.id]
  );
  return { entryId, account };
}

/** Dedo-duro da decisão sobre uma linha do extrato. */
export function auditLine(client: PoolClient, actor: Actor, line: LineRow, action: string, extra = "") {
  return appendAudit(actor, {
    category: "Edição", action, module: MODULE, section: "Extrato e Conciliação", entityType: "tesouraria-extrato-linha", entityId: line.id,
    details: `${line.line_date} · ${line.description} · ${Number(line.amount_cents) / 100}${extra ? ` · ${extra}` : ""}`
  }, client);
}

const candidatesSchema = z.object({ line: z.string().uuid("Linha do extrato inválida."), month: monthSchema.optional() });

/**
 * Para vincular uma linha: lançamentos do caixa com o mesmo valor e a natureza certa (até 45 dias de diferença,
 * ainda sem linha), contas para lançar uma receita/despesa nova e, numa entrada, a grade de contribuições do mês.
 */
export async function lineCandidates(actor: Actor, params: URLSearchParams) {
  const input = candidatesSchema.parse({ line: params.get("line") ?? "", month: params.get("month") || undefined });
  const found = await query<LineRow>(
    `select l.id, to_char(l.line_date,'YYYY-MM-DD') as line_date, l.description, l.amount_cents::text, l.document, l.status, s.reference_month
       from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id where l.id = $1`,
    [input.line]
  );
  const line = found.rows[0];
  if (!line) throw new AppError("Linha do extrato não encontrada.", 404, "NOT_FOUND");
  const amount = Number(line.amount_cents);
  const natures = naturesFor(amount);
  const can = await reconcileCapabilities(actor);
  const month = input.month ?? line.line_date.slice(0, 7);
  const [entries, accounts, workers, status] = await Promise.all([
    query(
      `select e.id, to_char(e.entry_date,'YYYY-MM-DD') as entry_date, e.description, e.amount_cents::text, e.account_code, a.name as account_name,
              a.nature, e.fund_source, e.payment_method
         from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code
        where e.archived_at is null and e.amount_cents = $2 and a.nature = any($3::text[])
          and e.entry_date between $4::date - 45 and $4::date + 45
          and not exists (select 1 from app.bank_statement_lines x where x.entry_id = e.id and x.id <> $1)
        order by abs(e.entry_date - $4::date), e.entry_date limit 50`,
      [line.id, Math.abs(amount), natures, line.line_date]
    ),
    can.launch
      ? query(
        `select code, name, nature, account_group from app.financial_accounts
          where not is_parent and active and nature = any($1::text[]) and code <> $2 order by code`,
        [natures, CONTRIBUTION_ACCOUNT]
      )
      : null,
    amount > 0 && can.contribution
      ? query(
        `select w.id as worker_id, w.full_name, coalesce(c.expected_cents, w.contribution_cents)::text as expected_cents,
                c.id as contribution_id, coalesce(c.paid_cents, 0)::text as paid_cents, to_char(c.paid_date,'YYYY-MM-DD') as paid_date,
                exists (select 1 from app.bank_statement_lines x where x.contribution_id = c.id and x.id <> $2) as linked
           from app.workers w
           left join app.treasury_contributions c on c.worker_id = w.id and c.reference_month = $1
          where w.status = 'active' order by w.full_name`,
        [month, line.id]
      )
      : null,
    monthStatus(dbPool(), month)
  ]);
  return {
    line: { ...line, amount_cents: amount },
    entries: entries.rows,
    accounts: accounts?.rows ?? [],
    contributions: { month, status, workers: workers?.rows ?? [] },
    capabilities: { launch: can.launch, contribution: amount > 0 && can.contribution }
  };
}

const reconcileSchema = z.object({
  line_id: z.string().uuid(),
  action: z.enum(["match", "create", "contribution", "ignore", "undo"]),
  entry_id: z.string().uuid().optional(),
  reason: z.string().trim().max(500).optional().default(""),
  // Lançamento novo, criado com a data, o valor e o documento da linha e origem Banco.
  entry: z.object({
    account_code: z.string().trim().max(12),
    description: z.string().trim().max(250),
    cost_center: z.string().trim().max(80),
    payment_method: z.string().trim().max(40),
    notes: z.string().trim().max(1000).optional().default("")
  }).optional(),
  // Contribuição do trabalhador no mês de referência.
  worker_id: z.string().uuid().optional(),
  reference_month: monthSchema.optional()
});

const brMonth = (month: string) => month.split("-").reverse().join("/");
const brMoney = (cents: number) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/**
 * Concilia a entrada do extrato com a contribuição do trabalhador no mês (a ficha financeira dele, tela Contribuições):
 * se ainda não há recebimento, a linha registra o recebimento (valor, data e forma) como a tela Contribuições faria;
 * se já há, só vincula quando o valor confere e a contribuição não está ligada a outra linha.
 * Serve ao "Vincular…" e ao "Lançar as classificadas" do link do extrato. Devolve o texto para o Dedo-duro.
 */
export async function linkContribution(client: PoolClient, actor: Actor, line: LineRow, workerId: string, month: string) {
  monthSchema.parse(month);
  const value = Number(line.amount_cents);
  if (value <= 0) throw new AppError("Só uma entrada do banco pode ser contribuição.");
  const worker = await client.query<{ full_name: string; contribution_cents: string }>(
    "select full_name, contribution_cents::text from app.workers where id = $1", [workerId]
  );
  if (!worker.rows[0]) throw new AppError("Trabalhador não encontrado.", 404, "NOT_FOUND");
  const name = worker.rows[0].full_name;
  const existing = await client.query<{ id: string; paid_cents: string; expected_cents: string; reference: string; notes: string }>(
    `select id, paid_cents::text, expected_cents::text, reference, notes from app.treasury_contributions
      where reference_month = $1 and worker_id = $2 for update`,
    [month, workerId]
  );
  const row = existing.rows[0];
  const paid = Number(row?.paid_cents ?? 0);
  if (row && paid > 0) {
    if (paid !== value) {
      throw new AppError(`A contribuição de ${name} em ${brMonth(month)} já está registrada com ${brMoney(paid)}, diferente desta linha (${brMoney(value)}). Confira em Contribuições.`);
    }
    const used = await client.query("select 1 from app.bank_statement_lines where contribution_id = $1 and id <> $2", [row.id, line.id]);
    if (used.rowCount) throw new AppError(`A contribuição de ${name} em ${brMonth(month)} já está conciliada com outra linha do extrato.`, 409, "ALREADY_LINKED");
  } else {
    // Ainda sem recebimento: a linha registra o recebimento (valor, data e forma) como a tela Contribuições faria.
    const guessed = guessPaymentMethod(line.description);
    await writeContribution(client, actor, {
      reference_month: month, worker_id: workerId,
      expected_cents: row ? Number(row.expected_cents) : Number(worker.rows[0].contribution_cents),
      paid_cents: value, paid_date: line.line_date,
      payment_method: guessed === "Débito em Conta" || guessed === "Não informado" ? "Transferência Bancária" : guessed,
      reference: row?.reference || line.document.slice(0, 120), notes: row?.notes ?? ""
    });
  }
  const contribution = await client.query<{ id: string }>(
    "select id from app.treasury_contributions where reference_month = $1 and worker_id = $2", [month, workerId]
  );
  await client.query(
    "update app.bank_statement_lines set status = 'matched', entry_id = null, contribution_id = $2, rule_id = null, decided_by = $3, decided_at = now(), reason = '' where id = $1",
    [line.id, contribution.rows[0].id, actor.id]
  );
  return `contribuição de ${name} (${brMonth(month)})${row && paid > 0 ? "" : " · recebimento registrado pela linha"}`;
}

/**
 * Concilia a linha do extrato: com um lançamento que já existe, com um lançamento novo criado ali mesmo
 * (mesmas regras do cadastro de Lançamentos: conta analítica e caixa do mês aberto) ou com a contribuição de um
 * trabalhador (registrando o recebimento, se ainda não estava); ou deixa a linha fora, ou desfaz.
 * Desfazer só solta a linha: o lançamento criado continua em Lançamentos e a contribuição continua recebida.
 */
export async function reconcileLine(actor: Actor, body: unknown) {
  const input = reconcileSchema.parse(body);
  if (input.action === "create") await requireResource(actor, treasuryEntries, "create");
  if (input.action === "contribution") await requireTreasury(actor, "update", "contribuicoes");
  return transaction(async (client) => {
    const found = await client.query<LineRow>(
      `select ${LINE_COLUMNS} from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id where l.id = $1 for update of l`,
      [input.line_id]
    );
    const line = found.rows[0];
    if (!line) throw new AppError("Linha do extrato não encontrada.", 404, "NOT_FOUND");
    if (input.action !== "undo" && line.status !== "pending") {
      throw new AppError("Esta linha já foi decidida. Use Desfazer antes de conciliar de novo.", 409, "ALREADY_DECIDED");
    }
    const amount = Number(line.amount_cents);
    const value = Math.abs(amount);
    const natures = naturesFor(amount);
    const wrongSide = wrongSideMessage(amount);
    const link = (entryId: string | null, contributionId: string | null) => client.query(
      "update app.bank_statement_lines set status = 'matched', entry_id = $2, contribution_id = $3, rule_id = null, decided_by = $4, decided_at = now(), reason = '' where id = $1",
      [line.id, entryId, contributionId, actor.id]
    );
    let linked = "";

    if (input.action === "match") {
      if (!input.entry_id) throw new AppError("Selecione o lançamento correspondente.");
      const entry = await client.query<{ amount_cents: string; description: string; entry_date: string; nature: string }>(
        `select e.amount_cents::text, e.description, to_char(e.entry_date,'DD/MM/YYYY') as entry_date, a.nature
           from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code where e.id = $1 and e.archived_at is null`,
        [input.entry_id]
      );
      if (!entry.rows[0]) throw new AppError("Lançamento não encontrado.");
      if (Number(entry.rows[0].amount_cents) !== value) throw new AppError("O valor do lançamento não confere com a linha do extrato.");
      if (!natures.includes(entry.rows[0].nature)) throw new AppError(wrongSide);
      const used = await client.query("select 1 from app.bank_statement_lines where entry_id = $1 and id <> $2", [input.entry_id, line.id]);
      if (used.rowCount) throw new AppError("Este lançamento já está conciliado com outra linha do extrato.", 409, "ALREADY_LINKED");
      await link(input.entry_id, null);
      linked = `lançamento de ${entry.rows[0].entry_date} — ${entry.rows[0].description}`;
    } else if (input.action === "create") {
      const entry = input.entry ?? { account_code: "", description: "", cost_center: "", payment_method: "" };
      const { account } = await launchForLine(client, actor, line, entry);
      linked = `novo lançamento ${entry.account_code} ${account.name} — ${entry.description}`;
    } else if (input.action === "contribution") {
      if (!input.worker_id || !input.reference_month) throw new AppError("Escolha o trabalhador e o mês da contribuição.");
      linked = await linkContribution(client, actor, line, input.worker_id, input.reference_month);
    } else if (input.action === "ignore") {
      if (input.reason.length < 3) throw new AppError("Informe o motivo para deixar a linha fora da conciliação.");
      await client.query(
        "update app.bank_statement_lines set status = 'ignored', entry_id = null, contribution_id = null, rule_id = null, decided_by = $3, decided_at = now(), reason = $2 where id = $1",
        [line.id, input.reason, actor.id]
      );
    } else {
      await client.query(
        "update app.bank_statement_lines set status = 'pending', entry_id = null, contribution_id = null, rule_id = null, decided_by = $2, decided_at = now(), reason = '' where id = $1",
        [line.id, actor.id]
      );
    }
    await auditLine(
      client, actor, line,
      input.action === "ignore" ? "Linha do extrato fora da conciliação" : input.action === "undo" ? "Conciliação desfeita" : "Conciliação de extrato bancário",
      [linked ? `com ${linked}` : "", input.reason].filter(Boolean).join(" · ")
    );
    return { status: input.action === "ignore" ? "ignored" : input.action === "undo" ? "pending" : "matched", linked };
  });
}

/** Relatório anual: totais por mês e por grupo do plano de contas. */
export async function treasuryReport(year: number) {
  const [months, groups] = await Promise.all([
    query(
      `select to_char(e.entry_date, 'YYYY-MM') as month,
              coalesce(sum(e.amount_cents) filter (where a.nature = 'Receita'), 0)::text as income,
              coalesce(sum(e.amount_cents) filter (where a.nature = 'Despesa'), 0)::text as expense
         from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code
        where e.archived_at is null and extract(year from e.entry_date) = $1
        group by 1 order by 1`,
      [year]
    ),
    query(
      `select a.nature, a.account_group, coalesce(sum(e.amount_cents), 0)::text as total
         from app.treasury_entries e join app.financial_accounts a on a.code = e.account_code
        where e.archived_at is null and extract(year from e.entry_date) = $1
        group by 1, 2 order by 1, 2`,
      [year]
    )
  ]);
  return { year, months: months.rows, groups: groups.rows };
}

export async function canCloseMonth(actor: Actor) {
  return hasModule(actor, "tesouraria", "caixa", "update");
}
