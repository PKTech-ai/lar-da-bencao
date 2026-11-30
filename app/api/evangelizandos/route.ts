import { requireActor } from "@/lib/auth";
import { appendAudit } from "@/lib/audit";
import { assertSameOrigin } from "@/lib/csrf";
import { query, transaction } from "@/lib/db";
import { errorResponse } from "@/lib/errors";
import { EDUCATION_LABEL } from "@/lib/education";
import {
  EVANGELIZANDO_COLUMNS, allowedGroups, assertGroupAllowed, canEditEducation, educationDepartment, requireEducation, withEffectiveStatus,
  type EvangelizandoRow
} from "@/lib/education-data";
import { evangelizandoSchema, evangelizandoValues, pickGroup, validateEvangelizando } from "@/lib/evangelizando-schema";
import { todayInSaoPaulo } from "@/lib/workers";

const createSchema = evangelizandoSchema.extend({ department_key: educationDepartment });

export async function GET(request: Request) {
  try {
    const actor = await requireActor();
    const department = await requireEducation(actor, new URL(request.url).searchParams.get("department") ?? "", "read", "evangelizandos");
    const groups = await allowedGroups(actor, department, "evangelizandos");
    const result = await query<EvangelizandoRow>(
      `select ${EVANGELIZANDO_COLUMNS} from app.evangelizandos e where e.department_key = $1 order by e.full_name`,
      [department]
    );
    const rows = result.rows.map((row) => withEffectiveStatus(row)).filter((row) => !groups || groups.includes(row.current_group ?? ""));
    return Response.json(
      { evangelizandos: rows, canEdit: await canEditEducation(actor, department, "evangelizandos"), scopedGroups: groups },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    const input = createSchema.parse(await request.json());
    const department = await requireEducation(actor, input.department_key, "create", "evangelizandos");
    const today = todayInSaoPaulo();
    const filled = input.filled_date || today;
    const year = Number(filled.slice(0, 4));
    const c = validateEvangelizando(input, department, today, year);
    const pick = pickGroup(input, department, c.group);
    assertGroupAllowed(await allowedGroups(actor, department, "evangelizandos"), pick.group);
    const id = await transaction(async (client) => {
      const inserted = await client.query<{ id: string }>(
        `insert into app.evangelizandos (full_name, birth_date, guardian_name, guardian_relation, guardian_phone, whatsapp, address,
            point_reference, father_name, father_contact, mother_name, mother_contact, religion, marital_status, rancho_requested, notes,
            department_key, filled_date, class_group, age_reference, valid_through_year, year_enrolled, status, created_by, updated_by,
            class_group_override, class_group_override_year)
         values ($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::date,$19,$20,$21,$21,'active',$22,$22,$23,$24)
         returning id`,
        [...evangelizandoValues(input), department, filled, pick.group, c.age, year, actor.id, pick.override, pick.override ? year : null]
      );
      await appendAudit(actor, {
        category: "Inclusão", action: "Matrícula de evangelizando", module: EDUCATION_LABEL[department], section: "Evangelizandos",
        entityType: "evangelizando", entityId: inserted.rows[0].id,
        details: `${pick.group}${pick.override ? ` (turma trocada; pela idade: ${c.group})` : ""} · matrícula ${year}${input.rancho_requested ? " · rancho solicitado ao Dpto Social" : ""}`
      }, client);
      return inserted.rows[0].id;
    });
    return Response.json({ id, group: pick.group }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
