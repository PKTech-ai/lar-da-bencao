import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Actor } from "@/lib/auth";
import { appendAudit } from "@/lib/audit";
import { query, transaction } from "@/lib/db";
import { serverEnv } from "@/lib/env";
import { AppError } from "@/lib/errors";
import { CONTRIBUTION_ACCOUNT, guessPaymentMethod } from "@/lib/extrato-conciliacao";
import { hashPin, sha256hex, verifyPin } from "@/lib/ingressos/acesso";
import { COST_CENTERS } from "@/lib/resources/defs/tesouraria";
import {
  assertPostingAccount, auditLine, launchForLine, LINE_COLUMNS, monthSchema, naturesFor, requireTreasury, wrongSideMessage, type LineRow
} from "@/lib/treasury";
import { HAS_SUGGESTION, requireLaunch } from "@/lib/treasury-rules";

/**
 * Link para classificar o extrato do mês, para quem sabe o que é cada movimento (ex.: o administrativo), sem login:
 * link com token + senha de 6 números (vale 7 dias, pode ser cancelado; 5 senhas erradas cancelam o link).
 * Pelo link aparecem só as linhas a conciliar sem lançamento igual, e a pessoa escolhe a conta do plano de contas
 * (ou "mensalidade de trabalhador") com uma observação. Nada é lançado: a Tesouraria confere e lança.
 */

export const SHARE_DAYS = 7;
export const SHARE_ATTEMPTS = 5;
export const SHARE_COOKIE = "lar_ext_ses";
const SESSION_HOURS = 12;
const MODULE = "Tesouraria";
const SECTION = "Extrato e Conciliação";
const NOT_FOUND = "Link não encontrado, vencido ou cancelado. Peça um link novo à Tesouraria.";
const brDate = (iso: string) => iso.split("-").reverse().join("/");

type ShareRow = { id: string; reference_month: string; recipient: string; expires_at: Date; pin_hash: string };
type SharedLine = {
  id: string; line_date: string; description: string; amount_cents: string; document: string;
  class_kind: "account" | "contribution" | null; class_account_code: string | null; class_note: string;
};
type SharedAccount = { code: string; name: string; nature: string; account_group: string };

// ---------- Tesouraria: gerar, listar e cancelar ----------

const createSchema = z.object({
  month: monthSchema,
  recipient: z.string().trim().min(2, "Escreva o nome de quem vai classificar.").max(80, "O nome pode ter até 80 letras.")
});

/** Gera o link do mês. A senha só aparece agora (o banco guarda só o resumo dela). */
export async function createShare(actor: Actor, body: unknown) {
  const input = createSchema.parse(body);
  await requireTreasury(actor, "update", "extrato");
  const token = randomBytes(24).toString("base64url");
  const pin = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const pinHash = await hashPin(pin);
  return transaction(async (client) => {
    const created = await client.query<{ id: string; expires_at: Date }>(
      `insert into app.bank_statement_shares (reference_month, recipient, token_hash, pin_hash, expires_at, created_by)
       values ($1, $2, $3, $4, now() + make_interval(days => $5), $6) returning id, expires_at`,
      [input.month, input.recipient, sha256hex(token), pinHash, SHARE_DAYS, actor.id]
    );
    const { id, expires_at } = created.rows[0];
    await appendAudit(actor, {
      category: "Inclusão", action: "Link de classificação do extrato criado", module: MODULE, section: SECTION,
      entityType: "tesouraria-extrato-link", entityId: id, details: `${input.month} · para ${input.recipient} · vale ${SHARE_DAYS} dias`
    }, client);
    return { id, url: new URL(`/classificar/${token}`, serverEnv().APP_URL).toString(), pin, expires_at };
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

// ---------- Pelo link: senha, sessão e classificação ----------

async function activeShare(token: string, client?: Pick<PoolClient, "query">) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const sql = `select id, reference_month, recipient, expires_at, pin_hash from app.bank_statement_shares
                where token_hash = $1 and revoked_at is null and expires_at > now()`;
  const result = client ? await client.query<ShareRow>(sql, [sha256hex(token)]) : await query<ShareRow>(sql, [sha256hex(token)]);
  return result.rows[0] ?? null;
}

/** Para a página do link: mês e nome de quem recebeu, ou null se o link não vale. */
export async function sharePreview(token: string) {
  const share = await activeShare(token);
  return share ? { month: share.reference_month, recipient: share.recipient } : null;
}

const sign = (value: string) => createHmac("sha256", `lar-extrato-link:${serverEnv().CRON_SECRET}`).update(value).digest("base64url");

function sessionFor(share: ShareRow) {
  const exp = Math.min(Date.now() + SESSION_HOURS * 3600_000, new Date(share.expires_at).getTime());
  const value = `${share.id}.${exp}`;
  return { value: `${value}.${sign(value)}`, maxAge: Math.max(60, Math.floor((exp - Date.now()) / 1000)) };
}

function sessionShareId(cookie: string | undefined) {
  const [id, exp, signature] = (cookie ?? "").split(".");
  if (!id || !exp || !signature || Number(exp) < Date.now()) return null;
  const expected = Buffer.from(sign(`${id}.${exp}`));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given) ? id : null;
}

/** Confere a senha; a 5ª errada cancela o link. Devolve o valor do cookie da sessão (12 horas, no máximo até o link vencer). */
export async function enterShare(token: string, body: unknown) {
  const { pin } = z.object({ pin: z.string().trim().regex(/^\d{6}$/, "A senha tem 6 números.") }).parse(body);
  const share = await activeShare(token);
  if (!share) throw new AppError(NOT_FOUND, 404, "NOT_FOUND");
  if (!(await verifyPin(pin, share.pin_hash))) {
    const updated = await query<{ failed_attempts: number }>(
      `update app.bank_statement_shares set failed_attempts = failed_attempts + 1,
              revoked_at = case when failed_attempts + 1 >= $2 then now() else revoked_at end,
              revoke_reason = case when failed_attempts + 1 >= $2 then 'senha errada ${SHARE_ATTEMPTS} vezes' else revoke_reason end
        where id = $1 returning failed_attempts`,
      [share.id, SHARE_ATTEMPTS]
    );
    const left = SHARE_ATTEMPTS - updated.rows[0].failed_attempts;
    if (left <= 0) {
      await appendAudit(null, {
        category: "Edição", action: "Link de classificação do extrato cancelado por senha errada", module: MODULE, section: SECTION,
        entityType: "tesouraria-extrato-link", entityId: share.id, details: `${share.reference_month} · para ${share.recipient}`
      });
      throw new AppError(`Senha errada ${SHARE_ATTEMPTS} vezes: o link foi cancelado. Peça um link novo à Tesouraria.`, 403, "LINK_LOCKED");
    }
    throw new AppError(`Senha errada. ${left === 1 ? "Resta 1 tentativa" : `Restam ${left} tentativas`}.`, 400, "WRONG_PIN");
  }
  await query("update app.bank_statement_shares set failed_attempts = 0 where id = $1", [share.id]);
  return sessionFor(share);
}

/** O link vale e a sessão é dele; senão, pede a senha (401) ou diz que o link não vale (404). */
export async function sessionShare(token: string, cookie: string | undefined) {
  const share = await activeShare(token);
  if (!share) throw new AppError(NOT_FOUND, 404, "NOT_FOUND");
  if (sessionShareId(cookie) !== share.id) throw new AppError("Digite a senha para entrar.", 401, "PIN_REQUIRED");
  return share;
}

/** O que a pessoa do link vê: as linhas a conciliar do mês sem lançamento igual e as contas que pode escolher. */
export async function sharedLines(share: ShareRow) {
  const [lines, accounts] = await Promise.all([
    query<SharedLine>(
      `select l.id, to_char(l.line_date,'YYYY-MM-DD') as line_date, l.description, l.amount_cents::text, l.document,
              l.class_kind, l.class_account_code, l.class_note
         from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id
        where s.reference_month = $1 and l.status = 'pending' and not ${HAS_SUGGESTION}
        order by l.line_date, l.id`,
      [share.reference_month]
    ),
    query<SharedAccount>(
      `select code, name, nature, account_group from app.financial_accounts
        where not is_parent and active and code <> $1 and nature in ('Receita', 'Despesa', 'Transferência') order by code`,
      [CONTRIBUTION_ACCOUNT]
    )
  ]);
  return { month: share.reference_month, recipient: share.recipient, expires_at: share.expires_at, lines: lines.rows, accounts: accounts.rows };
}

const classifySchema = z.object({
  line_id: z.string().uuid("Linha inválida."),
  kind: z.enum(["account", "contribution", ""]),
  account_code: z.string().trim().max(12).default(""),
  note: z.string().trim().max(300, "A observação pode ter até 300 letras.").default("")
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
    if (input.kind === "contribution") {
      if (amount < 0) throw new AppError("Mensalidade de trabalhador é entrada, e esta linha é uma saída.");
      what = "mensalidade de trabalhador";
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
              classified_share = $6, classified_name = $7
        where id = $1`,
      [line.id, input.kind || null, input.kind === "account" ? input.account_code : null, input.note,
        empty ? null : new Date().toISOString(), empty ? null : share.id, empty ? "" : share.recipient]
    );
    await appendAudit(null, {
      category: "Edição", action: "Linha do extrato classificada pelo link", module: MODULE, section: SECTION,
      entityType: "tesouraria-extrato-linha", entityId: line.id,
      details: `${line.line_date} · ${line.description} · ${amount / 100} · ${what}${input.note ? ` · “${input.note}”` : ""} · por ${share.recipient} pelo link`
    }, client);
    return { class_kind: input.kind || null, class_account_code: input.kind === "account" ? input.account_code : null, class_note: input.note };
  });
}

// ---------- Tesouraria: lançar as classificadas ----------

const launchSchema = z.object({
  line_ids: z.array(z.string().uuid()).min(1, "Nenhuma linha para lançar.").max(300, "Lance no máximo 300 linhas por vez."),
  centers: z.record(z.string(), z.enum(COST_CENTERS, { message: "Escolha o centro de custo de cada conta." }))
});

/**
 * Lança as linhas classificadas com conta: cada uma vira o seu lançamento (data, valor e documento da linha, origem
 * Banco), com a conta escolhida pelo link, o centro de custo escolhido aqui para cada conta e a forma adivinhada pelo
 * histórico. A observação de quem classificou entra na descrição. Tudo ou nada.
 */
export async function launchClassified(actor: Actor, body: unknown) {
  const input = launchSchema.parse(body);
  await requireLaunch(actor);
  const ids = [...new Set(input.line_ids)];
  return transaction(async (client) => {
    type Row = LineRow & { class_kind: string | null; class_account_code: string | null; class_note: string; classified_name: string; classified_day: string | null; has_suggestion: boolean };
    const found = await client.query<Row>(
      `select ${LINE_COLUMNS}, l.class_kind, l.class_account_code, l.class_note, l.classified_name,
              to_char(l.classified_at at time zone 'America/Manaus','YYYY-MM-DD') as classified_day, ${HAS_SUGGESTION} as has_suggestion
         from app.bank_statement_lines l join app.bank_statements s on s.id = l.statement_id
        where l.id = any($1::uuid[]) order by l.line_date, l.id for update of l`,
      [ids]
    );
    if (found.rowCount !== ids.length) throw new AppError("Alguma linha não foi encontrada. Recarregue a página.", 404, "NOT_FOUND");
    let total = 0;
    for (const line of found.rows) {
      const where = `A linha de ${brDate(line.line_date)} (${line.description.slice(0, 50)})`;
      if (line.status !== "pending") throw new AppError(`${where} já foi decidida. Recarregue a página.`, 409, "ALREADY_DECIDED");
      if (line.class_kind !== "account" || !line.class_account_code) throw new AppError(`${where} não está classificada com uma conta.`);
      if (line.has_suggestion) throw new AppError(`${where} já tem lançamento com o mesmo valor. Concilie essa pela sugestão.`, 409, "HAS_SUGGESTION");
      const center = input.centers[line.class_account_code];
      if (!center) throw new AppError(`Escolha o centro de custo da conta ${line.class_account_code}.`);
      const description = (line.class_note ? `${line.class_note} — ${line.description}` : line.description).slice(0, 250);
      const { account } = await launchForLine(client, actor, line, {
        account_code: line.class_account_code, description, cost_center: center, payment_method: guessPaymentMethod(line.description),
        notes: `Classificado por ${line.classified_name || "link do extrato"}${line.classified_day ? ` em ${brDate(line.classified_day)}` : ""} pelo link do extrato.`
      });
      await auditLine(client, actor, line, "Conciliação de extrato bancário",
        `pela classificação de ${line.classified_name || "link do extrato"} · novo lançamento ${line.class_account_code} ${account.name}`);
      total += Math.abs(Number(line.amount_cents));
    }
    return { launched: found.rows.length, total_cents: total };
  });
}
