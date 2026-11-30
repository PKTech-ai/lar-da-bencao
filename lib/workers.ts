import { z } from "zod";
import type { Actor } from "@/lib/auth";
import { cpfDigits, cpfSchemaMessage, isValidCpf } from "@/lib/cpf";
import { AppError, AuthorizationError } from "@/lib/errors";
import { query } from "@/lib/db";
import { workerModuleOf } from "@/lib/department-modules";
import { departmentModuleAccess, departmentsWithModule, hasModule, hasPermission } from "@/lib/permissions";
import { DOCTRINE_FUNCTIONS, type WorkerStatus } from "@/lib/worker-constants";
import { formatPersonName } from "@/lib/person-name";

export { DOCTRINE_FUNCTIONS, workerStatusLabel, type WorkerStatus } from "@/lib/worker-constants";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optionalText = (max: number) => z.string().trim().max(max).optional().default("");

export const fichaSchema = z.object({
  full_name: z.string().trim().min(2).max(160).transform(formatPersonName),
  /**
   * Nome na escala. Em branco (ou igual ao automático) o banco preenche o automático (app.workers_fill_scale_name);
   * ausente (cadastro online aplicado a ficha existente) mantém o que já estava gravado.
   */
  scale_name: z.string().trim().max(160).transform((value) => value.replace(/\s+/g, " ")).optional(),
  cpf: z.string().trim().refine(isValidCpf, cpfSchemaMessage).transform(cpfDigits),
  email: z.string().trim().email().optional().or(z.literal("")),
  phone: optionalText(40),
  birth_date: isoDate.optional().or(z.literal("")),
  naturality: optionalText(120),
  marital_status: optionalText(40),
  profession: optionalText(120),
  address: optionalText(300),
  filled_date: isoDate.optional().or(z.literal("")),
  volunteer_service: optionalText(2000),
  accepts_volunteer_law: z.boolean().default(false),
  image_authorization: z.boolean().default(false),
  functions: z.array(z.enum(DOCTRINE_FUNCTIONS)).max(DOCTRINE_FUNCTIONS.length).default([]),
  available_days: z.array(z.number().int().min(0).max(6)).max(7).default([0, 1, 3, 4, 5, 6]),
  contribution_cents: z.number().int().min(0).max(99_999_999_999).default(0),
  contribution_due_day: z.number().int().min(1).max(31).nullable().default(null),
  departments: z.array(z.string().regex(/^[a-z_]+$/)).min(1, "Selecione pelo menos um departamento.").max(12),
  notes: optionalText(2000)
});

export type Ficha = z.infer<typeof fichaSchema>;

export const decisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  meeting_date: isoDate,
  minute_ref: z.string().trim().max(200).default(""),
  reason: z.string().trim().max(2000).default(""),
  version: z.number().int().positive()
});

/** Funções só valem para quem atua na Doutrina (mesma regra do mock). */
export function normalizeFicha(input: Ficha): Ficha {
  return {
    ...input,
    departments: [...new Set(input.departments)].sort(),
    functions: input.departments.includes("doutrina") ? [...new Set(input.functions)].sort() : [],
    available_days: [...new Set(input.available_days)].sort()
  };
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

/**
 * Estado após editar a ficha: mudar departamentos ou funções de ficha aprovada, ou salvar
 * ficha reprovada, devolve para análise da Diretoria.
 */
export function statusAfterEdit(
  current: WorkerStatus,
  before: { departments: readonly string[]; functions: readonly string[] },
  after: { departments: readonly string[]; functions: readonly string[] }
): { status: WorkerStatus; resubmitted: boolean } {
  const changed = !sameSet(before.departments, after.departments) || !sameSet(before.functions, after.functions);
  if (current === "rejected" || ((current === "active" || current === "inactive") && changed)) {
    return { status: "pending", resubmitted: true };
  }
  return { status: current, resubmitted: false };
}

export function validateDecision(input: z.infer<typeof decisionSchema>, today: string) {
  if (input.meeting_date > today || Number.isNaN(Date.parse(input.meeting_date))) {
    throw new AppError("Informe uma data de deliberação válida, até hoje.");
  }
  if (input.decision === "rejected" && !input.reason) {
    throw new AppError("Informe o motivo da reprovação.");
  }
}

export function todayInSaoPaulo(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
}

/** Correção da ficha, inclusive a que chegou pelo formulário: somente o Administrador do Sistema. */
export function canEditWorkerFicha(actor: Actor) {
  return actor.role === "administrador";
}

/** Decisões da Diretoria (admissões, baixas): somente Administrador e Presidente com acesso total à Presidência. */
export async function canDecideAdmissions(actor: Actor) {
  if (!["administrador", "presidente"].includes(actor.role)) return false;
  return hasPermission(actor, "presidencia", "approve");
}

/**
 * Ver a área de Admissões: quem decide sempre entra.
 * Os demais só entram se o convite (ou a edição do acesso) marcou o flag.
 */
export async function canSeeAdmissions(actor: Actor) {
  if (await canDecideAdmissions(actor)) return true;
  const found = await query<{ admissions_access: boolean }>(
    "select admissions_access from app.users where id = $1",
    [actor.id]
  );
  if (found.rows[0]?.admissions_access === true) return true;
  // Quem recebeu o módulo Admissões em Usuários › Acesso também entra.
  const [secretaria, diretoria] = await Promise.all([departmentModuleAccess(actor, "secretaria"), departmentModuleAccess(actor, "diretoria")]);
  return secretaria.marked("admissoes") || diretoria.marked("admissoes");
}

/** Departamentos do ator em que ele tem a ação; `null` quando vale para todos. */
export async function departmentsWith(actor: Actor, action: "read" | "create" | "update"): Promise<string[] | null> {
  // Secretaria e Presidência acompanham as fichas de todos os departamentos.
  if (await hasModule(actor, "secretaria", "trabalhadores", action)) return null;
  if (action === "read" && (await hasModule(actor, "diretoria", "trabalhadores", "read"))) return null;
  const allowed = await departmentsWithModule(actor, workerModuleOf, action);
  const total = await query<{ count: number }>("select count(*)::int as count from app.departments where active");
  return allowed.length === total.rows[0].count ? null : allowed;
}

/** Garante que o ator pode mexer na ficha que toca estes departamentos. */
export async function assertWorkerScope(actor: Actor, action: "create" | "update", departments: readonly string[]) {
  const allowed = await departmentsWith(actor, action);
  if (allowed === null) return;
  if (!departments.some((department) => allowed.includes(department))) throw new AuthorizationError();
}

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> };

/** Só trabalhador aprovado e ativo no departamento pode ser escalado (regra do mock). */
export async function assertSchedulableWorker(db: Queryable, workerId: string, department: string, fn?: string) {
  const result = await db.query(
    `select w.functions from app.workers w
       join app.worker_departments wd on wd.worker_id = w.id and wd.department_key = $2
      where w.id = $1 and w.status = 'active'`,
    [workerId, department]
  );
  const row = result.rows[0] as { functions: string[] } | undefined;
  if (!row) throw new AppError("Trabalhador sem aprovação da Diretoria ou fora deste departamento.", 409, "WORKER_NOT_APPROVED");
  if (fn && !row.functions.includes(fn)) throw new AppError(`Trabalhador sem a função ${fn} na ficha.`, 409, "WORKER_FUNCTION_MISSING");
}

/**
 * Insere a ficha e os vínculos de departamento. Toda ficha nasce pendente, aguardando a Diretoria.
 * Usada pelo cadastro interno e pela revisão dos cadastros online.
 */
export async function insertWorker(db: Queryable, input: Ficha, options: { origin: string; authorId: string }) {
  const inserted = await db.query(
    `insert into app.workers (full_name, email, phone, birth_date, naturality, marital_status, profession, address,
        filled_date, volunteer_service, accepts_volunteer_law, image_authorization, functions, available_days,
        origin_department, notes, contribution_cents, contribution_due_day, status, created_by, updated_by, cpf, scale_name)
     values ($1,$2,$3,nullif($4,'')::date,$5,$6,$7,$8,coalesce(nullif($9,'')::date,$10::date),$11,$12,$13,$14,$15,$16,$17,$19,$20,'pending',$18,$18,$21,$22)
     returning id`,
    [input.full_name, input.email || null, input.phone || null, input.birth_date ?? "", input.naturality || null,
      input.marital_status || null, input.profession || null, input.address || null, input.filled_date ?? "", todayInSaoPaulo(),
      input.volunteer_service, input.accepts_volunteer_law, input.image_authorization, input.functions, input.available_days,
      options.origin, input.notes, options.authorId, input.contribution_cents, input.contribution_due_day, input.cpf, input.scale_name ?? null]
  );
  const workerId = (inserted.rows[0] as { id: string }).id;
  for (const department of input.departments) {
    await db.query("insert into app.worker_departments(worker_id, department_key) values ($1,$2)", [workerId, department]);
  }
  return workerId;
}

/**
 * Grava a ficha editada e troca os vínculos de departamento; `resubmitted` devolve a ficha para a Diretoria.
 * Devolve o nome na escala que ficou gravado (o banco pode preencher o automático).
 */
export async function updateWorkerFicha(
  db: Queryable,
  id: string,
  input: Ficha,
  options: { status: WorkerStatus; resubmitted: boolean; authorId: string }
) {
  const saved = await db.query(
    `update app.workers set full_name=$2, email=$3, phone=$4, birth_date=nullif($5,'')::date, naturality=$6,
        marital_status=$7, profession=$8, address=$9, filled_date=coalesce(nullif($10,'')::date, filled_date),
        volunteer_service=$11, accepts_volunteer_law=$12, image_authorization=$13, functions=$14, available_days=$15,
        notes=$16, status=$17, contribution_cents=$20, contribution_due_day=$21, cpf=$22, scale_name=coalesce($23, scale_name),
        requested_at=case when $18 then now() else requested_at end,
        approved_at=case when $18 then null else approved_at end,
        updated_by=$19, updated_at=now(), version=version+1
      where id=$1
      returning scale_name`,
    [id, input.full_name, input.email || null, input.phone || null, input.birth_date ?? "", input.naturality || null,
      input.marital_status || null, input.profession || null, input.address || null, input.filled_date ?? "",
      input.volunteer_service, input.accepts_volunteer_law, input.image_authorization, input.functions, input.available_days,
      input.notes, options.status, options.resubmitted, options.authorId, input.contribution_cents, input.contribution_due_day, input.cpf,
      input.scale_name ?? null]
  );
  await db.query("delete from app.worker_departments where worker_id=$1", [id]);
  for (const department of input.departments) {
    await db.query("insert into app.worker_departments(worker_id, department_key) values ($1,$2)", [id, department]);
  }
  return (saved.rows[0] as { scale_name: string | null } | undefined)?.scale_name ?? null;
}

/**
 * Telefone, e-mail e dados pessoais da ficha: só para quem coordena (edita) o departamento da ficha,
 * Secretaria e Presidência. Quem tem só Consulta vê nome, funções e situação.
 */
export async function contactScope(actor: Actor): Promise<string[] | null> {
  if (await hasModule(actor, "diretoria", "trabalhadores", "read")) return null;
  return departmentsWith(actor, "update");
}

export function canSeeContact(scope: string[] | null, departments: readonly string[]) {
  return scope === null || departments.some((department) => scope.includes(department));
}

const FICHA_BASICA = ["id", "full_name", "status", "functions", "departments", "available_days", "origin_department", "requested_at", "approved_at", "version"] as const;

/** Versão da ficha para quem só consulta: sem contato, CPF, endereço nem data de nascimento. */
export function fichaBasica<T extends Record<string, unknown>>(worker: T) {
  return Object.fromEntries(FICHA_BASICA.filter((key) => key in worker).map((key) => [key, worker[key]])) as Partial<T>;
}
