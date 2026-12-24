import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { appendAudit } from "@/lib/audit";
import { assertSameOrigin } from "@/lib/csrf";
import { loadCultoMonth } from "@/lib/culto-data";
import { transaction } from "@/lib/db";
import { AppError, errorResponse } from "@/lib/errors";
import {
  assertMonthVersion, canAuthorizeWeek, canEditDoutrina, insertSlots, loadAuthorizations, loadFixed, loadMedOutside, loadRecess, loadScale, loadScaleOptions, lockScales, pruneAuthorizations, requireDoutrina, reviewScale, saveAuthorization
} from "@/lib/doutrina-data";
import {
  RECESS_KINDS, THEME_MAX, authorizedWeeks, buildScale, canAddExtra, isExtraPosition, isValidMonth, isWeeklyMed, monthDays, parseFixedKey, parseSlotKey, recessKinds, recessSet, roleOf,
  scaleStatusLabel, slotAvailability, slotKey, studySequence, validateFixed, validateSlotChoice, weekStart, slotDate, type RecessDay, type ScaleStatus
} from "@/lib/doutrina-scale";

const monthSchema = z.string().refine(isValidMonth, "Mês inválido.");
const actionSchema = z.object({
  month: monthSchema,
  action: z.enum(["generate", "regenerate", "delete", "check", "approve", "publish"]),
  version: z.number().int().positive().optional()
});
const slotSchema = z.object({
  month: monthSchema,
  key: z.string().max(40),
  /** Pessoa, estudo ou tema (o tema digitado da palestra pública tem até THEME_MAX caracteres). */
  value: z.string().max(THEME_MAX + 10),
  version: z.number().int().positive(),
  /** Posição adicional: o trabalhador escolhido segue para as semanas seguintes do mês. */
  series: z.boolean().optional(),
  /** Motivo da autorização da Doutrina para a Mediúnica de quarta e sexta na mesma semana (só a coordenação). */
  authorize: z.string().trim().min(3, "Escreva o motivo da autorização (mínimo de 3 letras).").max(200, "O motivo pode ter até 200 letras.").optional()
});
const extraSchema = z.object({
  month: monthSchema,
  op: z.enum(["add", "remove"]),
  /** add: `dia-da-semana|seção|linha|dia`; remove: chave completa da posição extra. */
  key: z.string().max(40),
  version: z.number().int().positive()
});

const noStore = { "Cache-Control": "private, no-store" };

/** Dia sem escala (recesso ou evento da casa): ninguém é escalado. */
function recessError(ym: string, day: number, days: readonly RecessDay[]) {
  const kind = recessKinds(ym, days).get(day) ?? "recesso";
  const shown = `${String(day).padStart(2, "0")}/${ym.slice(5)}`;
  const what = kind === "recesso" ? "dia de recesso: a casa não abre" : `dia de ${RECESS_KINDS[kind].option}: não há escala`;
  return new AppError(`${shown} é ${what} e ninguém é escalado. Para escalar, escolha “Escala normal” para o dia.`, 409, "RECESS_DAY");
}
const audit = (section: string) => ({ module: "Doutrina", section, entityType: "scale_month" });

export async function GET(request: Request) {
  try {
    const actor = await requireActor();
    await requireDoutrina(actor, "read", "escalas");
    const ym = monthSchema.parse(new URL(request.url).searchParams.get("month"));
    const [scale, options, canEdit, fixed, outside, recess, culto, cultoEdit, authorizations, canAuthorize] = await Promise.all([
      loadScale(ym), loadScaleOptions(), canEditDoutrina(actor, "escalas"), loadFixed(), loadMedOutside(ym), loadRecess(ym),
      loadCultoMonth(ym), canEditDoutrina(actor, "culto-lar"),
      loadAuthorizations(ym), canAuthorizeWeek(actor)
    ]);
    const review = scale.month?.reviewed ? reviewScale(scale.assignments, options, ym, outside, authorizations) : null;
    return Response.json({
      month: scale.month ? { ...scale.month, statusLabel: scaleStatusLabel[scale.month.status] } : null,
      assignments: Object.fromEntries(scale.assignments),
      edited: [...scale.edited],
      extras: [...scale.extras],
      review,
      options,
      canEdit,
      fixed,
      /** Escalados na Mediúnica de quarta e sexta dos meses vizinhos nas semanas que viram o mês (RN-ESC-001). */
      outside,
      /** Autorizações da Doutrina para quarta e sexta na mesma semana, e se a pessoa logada pode autorizar. */
      authorizations,
      canAuthorize: canEdit && canAuthorize,
      /** Dias sem escala do mês (recesso ou evento da casa), com o tipo. */
      recess,
      /** Culto no Lar do mês (penúltimo sábado, 19:30 às 20:30), na folha de sábado; quem tem Alterar em Culto no Lar escolhe Dirigente e Expositor. */
      culto: { ...culto, canEdit: cultoEdit }
    }, { headers: noStore });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Operações do mês: gerar, gerar novamente, excluir, conferir, aprovar e publicar. */
export async function POST(request: Request) {
  let actor = null;
  try {
    assertSameOrigin(request);
    actor = await requireActor();
    await requireDoutrina(actor, "update", "escalas");
    const input = actionSchema.parse(await request.json());
    const author = actor;
    const result = await transaction(async (client) => {
      await lockScales(client);
      const scale = await loadScale(input.month, client, true);
      assertMonthVersion(scale.month, input.version);
      const current = scale.month && scale.month.status !== "deleted" ? scale.month : null;
      const [year, monthNumber] = input.month.split("-").map(Number);
      const setStatus = async (status: ScaleStatus, reviewed: boolean, extra = "") => {
        await client.query(
          `update app.scale_months set status=$2, reviewed=$3, updated_by=$4, updated_at=now(), version=version+1 ${extra} where id=$1`,
          [current!.id, status, reviewed, author.id]
        );
      };

      if (input.action === "generate" || input.action === "regenerate") {
        if (current && input.action === "generate") {
          throw new AppError("Já existe escala neste mês. Use “Gerar novamente” para substituí-la.", 409, "SCALE_EXISTS");
        }
        const options = await loadScaleOptions(client);
        // Fixo que deixou de valer (afastado, sem a função ou sem o dia) não entra: a vaga volta para a regra normal.
        const fixedRows = await loadFixed(client);
        const fixed = new Map<string, string>();
        const skipped: string[] = [];
        for (const row of fixedRows) {
          const pattern = parseFixedKey(row.key);
          const worker = options.workers.find((w) => w.id === row.worker_id);
          if (pattern && !validateFixed(pattern, worker, fixed)) fixed.set(row.key, row.worker_id);
          else skipped.push(`${row.worker_name} (${row.section_name} → ${row.role_label})`);
        }
        // Mediúnica de quarta/sexta dos meses vizinhos contam na semana que vira o mês (RN-ESC-001).
        const outside = await loadMedOutside(input.month, client);
        // Recesso: as posições ficam vazias e ninguém é escalado nesses dias.
        const recess = recessSet(input.month, await loadRecess(input.month, client));
        const generated = buildScale(input.month, options.workers, options.speakers, options.studies, fixed, outside, recess);
        // Fixo que ficou de fora num dia por já estar na Mediúnica da outra reunião da semana.
        const medSkipped: string[] = [];
        for (const row of fixedRows) {
          const pattern = fixed.has(row.key) ? parseFixedKey(row.key) : null;
          if (!pattern) continue;
          const days = monthDays(input.month, pattern.dow).filter((day) => !recess.has(day) && generated.get(slotKey({ ...pattern, day })) !== `w:${row.worker_id}`);
          if (days.length) medSkipped.push(`${row.worker_name} (dia ${days.map((d) => String(d).padStart(2, "0")).join(", ")})`);
        }
        const saved = await client.query<{ id: string }>(
          `insert into app.scale_months (department_key, year, month, status, reviewed, generated_at, created_by, updated_by)
           values ('doutrina', $1, $2, 'generated', false, now(), $3, $3)
           on conflict (department_key, year, month) do update
             set status='generated', reviewed=false, generated_at=now(), deleted_at=null, deleted_by=null, published_at=null,
                 updated_by=$3, updated_at=now(), version=app.scale_months.version+1
           returning id`,
          [year, monthNumber, author.id]
        );
        const monthId = saved.rows[0].id;
        const removed = await client.query("delete from app.scale_assignments where scale_month_id=$1", [monthId]);
        // Posições além do mínimo só nascem de fixos em adicional: ficam marcadas como adicionais.
        const slots = [...generated];
        await insertSlots(client, monthId, input.month, slots.filter(([key]) => !isExtraPosition(parseSlotKey(key)!)));
        await insertSlots(client, monthId, input.month, slots.filter(([key]) => isExtraPosition(parseSlotKey(key)!)), { extra: true });
        await pruneAuthorizations(client);
        const missing = [...generated].filter(([key, value]) => !value && !recess.has(parseSlotKey(key)!.day)).length;
        await appendAudit(author, {
          category: removed.rowCount ? "Edição" : "Inclusão",
          action: removed.rowCount ? "Exclusão e nova geração de escala" : "Geração de escala",
          ...audit("Escala mensal"), entityId: monthId,
          details: `${input.month}: ${removed.rowCount ?? 0} removida(s) · ${generated.size} gerada(s) · ${missing} vaga(s) pendente(s) · ${fixed.size} fixo(s)${skipped.length ? ` · fixos ignorados: ${skipped.join("; ")}` : ""}${medSkipped.length ? ` · fixos fora por já estarem na outra Mediúnica da semana: ${medSkipped.join("; ")}` : ""}`
        }, client);
        return { removed: removed.rowCount ?? 0, added: generated.size, missing, fixed: fixed.size, skipped, medSkipped, recess: recess.size };
      }

      if (!current) throw new AppError("Não há escala ativa neste mês. Gere a escala primeiro.", 404, "SCALE_NOT_FOUND");

      if (input.action === "delete") {
        const removed = await client.query("delete from app.scale_assignments where scale_month_id=$1", [current.id]);
        await client.query(
          `update app.scale_months set status='deleted', reviewed=false, deleted_at=now(), deleted_by=$2, published_at=null,
             updated_by=$2, updated_at=now(), version=version+1 where id=$1`,
          [current.id, author.id]
        );
        await pruneAuthorizations(client);
        await appendAudit(author, {
          category: "Exclusão", action: "Exclusão de escala", ...audit("Escala mensal"), entityId: current.id,
          details: `${input.month}: ${removed.rowCount ?? 0} posição(ões) removida(s). Frequências continuam registradas.`
        }, client);
        return { removed: removed.rowCount ?? 0 };
      }

      const review = reviewScale(scale.assignments, await loadScaleOptions(client), input.month, await loadMedOutside(input.month, client),
        await loadAuthorizations(input.month, client));
      const issues = review.conflicts.length + review.invalid.length;

      if (input.action === "publish") {
        if (current.status !== "approved") throw new AppError("Aprove a escala antes de publicar.", 409, "NOT_APPROVED");
        // A escala de um mês vizinho pode ter mudado depois da aprovação.
        if (issues) throw new AppError("A escala tem pendências. Use “Conferir”, corrija e aprove de novo antes de publicar.", 409, "PENDING_ISSUES");
        await setStatus("published", true, ", published_at=now()");
        await appendAudit(author, { category: "Edição", action: "Publicação de escala", ...audit("Escala mensal"), entityId: current.id, details: input.month }, client);
        return { status: "published" };
      }

      if (input.action === "check" || issues) {
        await setStatus(issues ? "pending_issues" : "checked", true);
        await appendAudit(author, {
          category: "Edição", action: "Conferência de escala", ...audit("Escala mensal"), entityId: current.id,
          result: issues && input.action === "approve" ? "denied" : "success",
          details: `${input.month}: ${review.conflicts.length} conflito(s), ${review.invalid.length} posição(ões) inválida(s)`
        }, client);
        return { status: issues ? "pending_issues" : "checked", review, approved: false };
      }
      await setStatus("approved", true);
      await appendAudit(author, { category: "Edição", action: "Aprovação de escala", ...audit("Escala mensal"), entityId: current.id, details: input.month }, client);
      return { status: "approved", review, approved: true };
    });
    return Response.json(result);
  } catch (error) {
    if (actor) {
      await appendAudit(actor, {
        category: "Edição", action: "Falha em operação de escala", ...audit("Escala mensal"), result: "failed",
        reasonCode: error instanceof AppError ? error.code : "INTERNAL_ERROR"
      }).catch(console.error);
    }
    return errorResponse(error);
  }
}

/** Troca manual de uma posição. Volta a escala para conferência. */
export async function PATCH(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    await requireDoutrina(actor, "update", "escalas");
    const input = slotSchema.parse(await request.json());
    const slot = parseSlotKey(input.key);
    if (!slot) throw new AppError("Posição inválida.");
    const result = await transaction(async (client) => {
      await lockScales(client);
      const scale = await loadScale(input.month, client, true);
      if (!scale.month || scale.month.status === "deleted") throw new AppError("Não há escala ativa neste mês.", 404, "SCALE_NOT_FOUND");
      assertMonthVersion(scale.month, input.version);
      if (!scale.assignments.has(input.key)) throw new AppError("Posição inexistente nesta escala.", 404, "SLOT_NOT_FOUND");
      const closed = await loadRecess(input.month, client);
      const recess = recessSet(input.month, closed);
      if (input.value && recess.has(slot.day)) throw recessError(input.month, slot.day, closed);
      const options = await loadScaleOptions(client);
      const outside = await loadMedOutside(input.month, client);
      // Autorização da Doutrina: gravada antes da posição, porque o banco confere na hora.
      const workerId = input.value.startsWith("w:") ? input.value.slice(2) : null;
      const authorizations = await loadAuthorizations(input.month, client);
      const authorized = new Set(authorizedWeeks(authorizations));
      let authorizedNow = "";
      if (input.authorize) {
        if (!workerId || !slotAvailability(input.month, slot, workerId, { assignments: scale.assignments, outside, authorized }).needsAuthorization) {
          throw new AppError("Esta escolha não precisa de autorização da Doutrina.", 409, "NOT_NEEDED");
        }
        if (!(await canAuthorizeWeek(actor, client))) throw new AppError("Só a coordenação da Doutrina ou o Administrador pode autorizar.", 403, "FORBIDDEN");
        const week = weekStart(slotDate(input.month, slot.day));
        authorized.add(`${workerId}|${week}`);
        authorizedNow = `${options.workers.find((w) => w.id === workerId)?.name ?? "Trabalhador"} — ${input.authorize}`;
      }
      // Ninguém em duas funções na mesma data; Mediúnica só numa das reuniões (quarta ou sexta) da semana, salvo autorização.
      const problem = validateSlotChoice(input.month, slot, input.value, { ...options, assignments: scale.assignments, outside, authorized });
      if (problem) throw new AppError(problem, 409, "SLOT_INVALID");
      if (input.authorize) await saveAuthorization(client, workerId!, weekStart(slotDate(input.month, slot.day)), input.authorize, actor.id);
      const before = scale.assignments.get(input.key);
      await insertSlots(client, scale.month.id, input.month, [[input.key, input.value]], { edited: true });
      const followed: number[] = [];
      const busyDays: number[] = [];
      const medDays: number[] = [];
      const recessDays: number[] = [];
      if (input.series && isExtraPosition(slot) && input.value.startsWith("w:")) {
        const current = new Map(scale.assignments).set(input.key, input.value);
        for (const day of monthDays(input.month, slot.dow).filter((d) => d > slot.day)) {
          if (recess.has(day)) {
            recessDays.push(day);
            continue;
          }
          const prefix = `${slot.dow}|${slot.si}|${slot.ri}|${day}|`;
          const keys = [...current.keys()].filter((k) => k.startsWith(prefix));
          if (!keys.length || keys.some((k) => current.get(k) === input.value)) continue;
          // Já escalado em outra atividade nesse dia: não cria duplicidade sozinho.
          if ([...current].some(([k, v]) => v === input.value && k.startsWith(`${slot.dow}|`) && k.split("|")[3] === String(day))) {
            busyDays.push(day);
            continue;
          }
          let target = slotKey({ ...slot, day });
          if (current.get(target)) target = slotKey({ ...slot, day, pos: Math.max(roleOf(slot).min, ...keys.map((k) => Number(k.split("|")[4]) + 1)) });
          // Já está na outra Mediúnica (quarta/sexta) dessa semana: fica de fora (a autorização vale só para a data escolhida).
          if (isWeeklyMed(slot) && slotAvailability(input.month, parseSlotKey(target)!, input.value.slice(2), { assignments: current, outside }).blocked) {
            medDays.push(day);
            continue;
          }
          if (validateSlotChoice(input.month, parseSlotKey(target)!, input.value, { ...options, assignments: current, outside })) continue;
          await insertSlots(client, scale.month.id, input.month, [[target, input.value]], { edited: true, extra: true });
          current.set(target, input.value);
          followed.push(day);
        }
      }
      // Roteiro numerado: os dias seguintes da mesma linha recebem os próximos números.
      // Na palestra pública cada dia tem o seu tema (mesmo quando é um roteiro do ESE): não há sequência.
      const sequenced: number[] = [];
      if (roleOf(slot).type === "STUDY" && roleOf(slot).section.s !== "PALESTRA" && input.value.startsWith("t:")) {
        const days = monthDays(input.month, slot.dow).filter((d) => d > slot.day && !recess.has(d) && scale.assignments.has(slotKey({ ...slot, day: d })));
        const rows = studySequence(options.studies, input.value.slice(2), days.length)
          .map((study, i): [string, string] => [slotKey({ ...slot, day: days[i] }), `t:${study.id}`]);
        await insertSlots(client, scale.month.id, input.month, rows, { edited: true });
        sequenced.push(...days.slice(0, rows.length));
      }
      const updated = await client.query<{ version: number }>(
        `update app.scale_months set status='in_review', reviewed=false, published_at=null, updated_by=$2, updated_at=now(), version=version+1
          where id=$1 returning version`,
        [scale.month.id, actor.id]
      );
      await pruneAuthorizations(client);
      if (authorizedNow) {
        await appendAudit(actor, {
          category: "Edição", action: "Autorização da Doutrina: Mediúnica na quarta e na sexta da mesma semana", ...audit("Escala mensal"), entityId: scale.month.id,
          details: `${input.month} · dia ${slot.day} · ${roleOf(slot).section.n} → ${roleOf(slot).label} · ${authorizedNow}`
        }, client);
      }
      await appendAudit(actor, {
        category: "Edição", action: "Alteração manual de escala", ...audit("Escala mensal"), entityId: scale.month.id,
        details: `${input.month} · ${roleOf(slot).section.n} → ${roleOf(slot).label} · dia ${slot.day}${followed.length ? ` · repetido nos dias ${followed.join(", ")}` : ""}${medDays.length ? ` · fora dos dias ${medDays.join(", ")} (já está na outra Mediúnica da semana)` : ""}${sequenced.length ? ` · sequência nos dias ${sequenced.join(", ")}` : ""}`,
        before: { value: before }, after: { value: input.value }
      }, client);
      return { version: updated.rows[0].version, followed: followed.length, busyDays, medDays, recessDays, sequenced };
    });
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}

/** Posições adicionais (passistas do Grupo do Passe, recepcionistas, psicofônicos e dialogadores). */
export async function PUT(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    await requireDoutrina(actor, "update", "escalas");
    const input = extraSchema.parse(await request.json());
    const result = await transaction(async (client) => {
      await lockScales(client);
      const scale = await loadScale(input.month, client, true);
      if (!scale.month || scale.month.status === "deleted") throw new AppError("Não há escala ativa neste mês.", 404, "SCALE_NOT_FOUND");
      assertMonthVersion(scale.month, input.version);
      let key: string;
      if (input.op === "add") {
        const slot = parseSlotKey(`${input.key}|0`);
        if (!slot || !canAddExtra(slot)) throw new AppError("Esta função não aceita posições adicionais.");
        const closed = await loadRecess(input.month, client);
        if (recessSet(input.month, closed).has(slot.day)) throw recessError(input.month, slot.day, closed);
        const prefix = `${input.key}|`;
        const used = [...scale.assignments.keys()].filter((k) => k.startsWith(prefix)).map((k) => Number(k.split("|")[4]));
        if (!used.length) throw new AppError("Dia fora desta escala.", 404, "SLOT_NOT_FOUND");
        key = slotKey({ ...slot, pos: Math.max(roleOf(slot).min, Math.max(...used) + 1) });
        await insertSlots(client, scale.month.id, input.month, [[key, ""]], { edited: true, extra: true });
      } else {
        if (!scale.extras.has(input.key)) throw new AppError("Somente posições adicionais podem ser removidas.", 409, "NOT_EXTRA");
        key = input.key;
        await client.query("delete from app.scale_assignments where scale_month_id=$1 and slot_key=$2", [scale.month.id, key]);
      }
      const updated = await client.query<{ version: number }>(
        `update app.scale_months set status='in_review', reviewed=false, published_at=null, updated_by=$2, updated_at=now(), version=version+1
          where id=$1 returning version`,
        [scale.month.id, actor.id]
      );
      await pruneAuthorizations(client);
      await appendAudit(actor, {
        category: input.op === "add" ? "Inclusão" : "Exclusão",
        action: input.op === "add" ? "Posição adicional na escala" : "Remoção de posição adicional",
        ...audit("Escala mensal"), entityId: scale.month.id, details: `${input.month} · ${key}`
      }, client);
      return { key, version: updated.rows[0].version };
    });
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
