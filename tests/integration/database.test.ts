import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createActor, enabled, owner } from "./setup";

type Actor = Awaited<ReturnType<typeof createActor>>;
const current = vi.hoisted(() => ({ actor: null as unknown }));
vi.mock("@/lib/auth", () => ({ requireActor: async () => current.actor }));
vi.mock("@/lib/csrf", () => ({ assertSameOrigin: () => undefined }));

const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
const json = (method: string, body?: object, url = "https://app.test/x") =>
  new Request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

describe.skipIf(!enabled)("Postgres real (papel de runtime lar_app)", async () => {
  const { query, transaction, dbPool } = await import("@/lib/db");
  const { appendAudit } = await import("@/lib/audit");
  const { hasPermission } = await import("@/lib/permissions");
  let admin: Actor;
  let president: Actor;
  let coordinator: Actor;
  let worker: Actor;

  beforeAll(async () => {
    admin = await createActor("administrador");
    president = await createActor("presidente");
    coordinator = await createActor("coordenador", ["doutrina", "infancia"]);
    worker = await createActor("trabalhador", ["doutrina"]);
    await owner((client) => client.query(
      "update app.feature_flags set enabled = true, uat_reference = 'teste de integração' where key like 'module\\_%' or key in ('business_modules','legacy_import')"
    ));
  });
  afterAll(async () => { await dbPool().end(); });

  it("grava no Dedo-duro com cadeia íntegra (pgcrypto via search_path)", async () => {
    await appendAudit(admin, { category: "Segurança", action: "Teste de integração", module: "Sistema" });
    await appendAudit(admin, { category: "Segurança", action: "Teste de integração 2", module: "Sistema" });
    const chain = await query<{ valid: boolean; event_count: string }>("select * from app.verify_audit_chain()");
    expect(chain.rows[0].valid).toBe(true);
    expect(Number(chain.rows[0].event_count)).toBeGreaterThanOrEqual(2);
  });

  it("runtime não altera auditoria nem exclui cadastros", async () => {
    await expect(query("delete from app.audit_events")).rejects.toThrow(/permission denied/);
    await expect(query("update app.audit_events set action = 'x'")).rejects.toThrow(/permission denied/);
    await expect(query("delete from app.workers")).rejects.toThrow(/permission denied/);
    await expect(query("update app.feature_flags set wave = '3'")).rejects.toThrow(/permission denied/);
  });

  it("matriz de permissões do seed", async () => {
    expect(await hasPermission(admin, "tesouraria", "delete")).toBe(true);
    expect(await hasPermission(coordinator, "department", "update", "doutrina")).toBe(true);
    expect(await hasPermission(coordinator, "department", "update", "juventude")).toBe(false);
    expect(await hasPermission(coordinator, "department", "update")).toBe(false);
    expect(await hasPermission(worker, "department", "read", "doutrina")).toBe(true);
    expect(await hasPermission(worker, "department", "update", "doutrina")).toBe(false);
    expect(await hasPermission(worker, "users", "admin")).toBe(false);
    expect(await hasPermission(president, "presidencia", "approve")).toBe(true);
    expect(await hasPermission(coordinator, "presidencia", "approve")).toBe(false);
    expect(await hasPermission(coordinator, "education_class", "update", "infancia")).toBe(true);
  });

  it("acesso por pessoa: Chamada, Consulta e Coordenação", async () => {
    // Evangelizador que também é médium: Chamada na Infância, nada na Doutrina.
    const caller = await createActor("trabalhador", ["infancia"], "chamada");
    expect(await hasPermission(caller, "department", "read", "infancia")).toBe(false);
    expect(await hasPermission(caller, "education_class", "update", "infancia")).toBe(true);
    expect(await hasPermission(caller, "education_class", "update", "juventude")).toBe(false);
    expect(await hasPermission(caller, "department", "read", "doutrina")).toBe(false);
    expect(await query<{ level: string | null }>("select app.page_level($1, 'infancia') as level", [caller.id]).then((r) => r.rows[0].level)).toBeNull();
    // Consulta vê sem alterar; Coordenação altera, mesmo sem o perfil de Coordenador.
    const reader = await createActor("trabalhador", ["doutrina"], "consulta");
    expect(await hasPermission(reader, "department", "read", "doutrina")).toBe(true);
    expect(await hasPermission(reader, "department", "update", "doutrina")).toBe(false);
    // Coordenador de outro departamento com só Consulta aqui: vê, mas não altera turma, cronograma nem anexos.
    const visitor = await createActor("coordenador", ["infancia"], "consulta");
    expect(await hasPermission(visitor, "department", "read", "infancia")).toBe(true);
    expect(await hasPermission(visitor, "department", "update", "infancia")).toBe(false);
    expect(await hasPermission(visitor, "education_class", "update", "infancia")).toBe(false);
    expect(await hasPermission(visitor, "attachments", "create", "infancia")).toBe(false);
    expect(await hasPermission(visitor, "attachments", "read", "infancia")).toBe(true);
    const evangelizer = await createActor("evangelizador", ["infancia"], "consulta");
    expect(await hasPermission(evangelizer, "education_class", "update", "infancia")).toBe(false);
    const lead = await createActor("trabalhador", ["doutrina"], "coordenacao");
    expect(await hasPermission(lead, "department", "update", "doutrina")).toBe(true);
    expect(await hasPermission(lead, "department", "update", "juventude")).toBe(false);
  });

  it.each([
    // [perfil, departamentos, recurso, ação, departamento, esperado]
    ["trabalhador", ["doutrina"], "department", "create", "doutrina", false],
    ["trabalhador", ["doutrina"], "audit", "read", null, false],
    ["trabalhador", ["doutrina"], "attachments", "admin", null, false],
    ["evangelizador", ["infancia"], "department", "update", "infancia", false],
    ["evangelizador", ["infancia"], "education_class", "update", "infancia", true],
    ["evangelizador", ["infancia"], "education_class", "update", "juventude", false],
    ["tesoureiro", [], "department", "read", "doutrina", false],
    ["tesoureiro", [], "tesouraria", "update", null, true],
    ["conselheiro_fiscal", [], "tesouraria", "update", null, false],
    ["conselheiro_fiscal", [], "tesouraria", "read", null, true],
    ["secretario", [], "users", "admin", null, false],
    ["secretario", [], "secretaria", "read", null, true],
    ["auditor", [], "audit", "export", null, true],
    ["auditor", [], "department", "read", "doutrina", false],
    ["vice_presidente", [], "presidencia", "approve", null, false],
    ["presidente", [], "modules", "admin", null, false],
    ["presidente", [], "users", "admin", null, false],
    ["brecho", ["assistencia_social"], "department", "read", "doutrina", false],
    ["coordenador", ["doutrina"], "attachments", "admin", null, false],
    ["coordenador", ["doutrina"], "legacy_import", "admin", null, false]
  ] as const)("autorização: %s %j %s:%s@%s → %s", async (role, departments, resource, action, department, expected) => {
    const actor = await createActor(role, [...departments]);
    expect(await hasPermission(actor, resource, action, department)).toBe(expected);
  });

  it("perfil suspenso perde todas as permissões", async () => {
    const actor = await createActor("coordenador", ["doutrina"]);
    await owner((client) => client.query("update app.users set status = 'suspended' where id = $1", [actor.id]));
    expect(await hasPermission(actor, "department", "read", "doutrina")).toBe(false);
  });

  it("revoga sessões no Auth e marca o corte na aplicação", async () => {
    const target = await createActor("trabalhador");
    await owner((client) => client.query("insert into auth.sessions (id, user_id) values (gen_random_uuid(), $1), (gen_random_uuid(), $1)", [target.authUserId]));
    const { revokeAllSessions } = await import("@/lib/sessions");
    const removed = await transaction((client) => revokeAllSessions(client, target.id, target.authUserId));
    expect(Number(removed)).toBe(2);
    const marker = await query<{ sessions_valid_after: Date }>("select sessions_valid_after from app.users where id=$1", [target.id]);
    expect(marker.rows[0].sessions_valid_after).toBeInstanceOf(Date);
  });

  it("login registra tentativas e bloqueia após 5 falhas", async () => {
    const { attemptKey, loginLockout, recordAttempt } = await import("@/lib/login-throttle");
    const keys = { email: attemptKey("email", `x-${randomUUID()}@t.local`), ip: attemptKey("ip", randomUUID()) };
    for (let i = 0; i < 5; i += 1) await recordAttempt(keys, false);
    expect(await loginLockout(keys)).toBe(15);
    await recordAttempt(keys, true);
    const other = { ...keys, ip: attemptKey("ip", randomUUID()) };
    expect(await loginLockout(other)).toBe(0);
  });

  it("fluxo de admissão completo com escopo e decisão da Diretoria", async () => {
    const workers = await import("@/app/api/workers/route");
    const decision = await import("@/app/api/workers/[id]/decision/route");
    current.actor = coordinator;
    const created = await workers.POST(json("POST", { full_name: "Integração Passista", departments: ["doutrina"], functions: ["Passista", "Psicofônico"], available_days: [0, 3, 5] }));
    expect(created.status).toBe(201);
    const { id } = await created.json();
    current.actor = worker;
    const list = await (await workers.GET(json("GET", undefined, "https://app.test/api/workers?status=pending"))).json();
    expect(list.workers.some((w: { id: string }) => w.id === id)).toBe(true);
    current.actor = coordinator;
    expect((await decision.POST(json("POST", { decision: "approved", meeting_date: "2026-09-01", version: 1 }), { params: Promise.resolve({ id }) })).status).toBe(403);
    current.actor = president;
    const approved = await decision.POST(json("POST", { decision: "approved", meeting_date: "2026-09-01", minute_ref: "Ata teste", version: 1 }), { params: Promise.resolve({ id }) });
    expect(approved.status).toBe(200);
    const row = await query<{ status: string }>("select status from app.workers where id=$1", [id]);
    expect(row.rows[0].status).toBe("active");
  });

  it("gera, confere, aprova e publica a escala da Doutrina", async () => {
    const scale = await import("@/app/api/doutrina/scale/route");
    await owner(async (client) => {
      for (let i = 0; i < 30; i += 1) {
        const w = await client.query<{ id: string }>(
          `insert into app.workers (full_name, status, functions, available_days) values ($1, 'active',
             array['Passista','Psicofônico','Dialogador','Dirigente de Reunião','Dirigente de Estudo','Expositor de Estudo','Palestrante','Dirigente de Palestra','Entrevistador','Recepcionista'], '{0,1,3,4,5,6}') returning id`,
          [`Escala ${String(i).padStart(2, "0")}`]
        );
        await client.query("insert into app.worker_departments values ($1, 'doutrina')", [w.rows[0].id]);
      }
    });
    current.actor = coordinator;
    // Ano aleatório: o teste pode rodar de novo no mesmo banco.
    const year = 2040 + Math.floor(Math.random() * 50);
    const ym = `${year}-03`;
    await owner((client) => client.query("delete from app.scale_months where department_key = 'doutrina' and year = $1 and month = 3", [year]));
    const post = (body: object) => scale.POST(json("POST", { month: ym, ...body }));
    const generated = await post({ action: "generate" });
    expect(generated.status).toBe(200);
    expect((await generated.json()).missing).toBeGreaterThanOrEqual(0);
    const state = await (await scale.GET(json("GET", undefined, `https://app.test/x?month=${ym}`))).json();
    expect(Object.keys(state.assignments).length).toBeGreaterThan(100);
    const extra = await scale.PUT(json("PUT", { month: ym, op: "add", key: `5|4|1|${(await import("@/lib/doutrina-scale")).monthDays(ym, 5)[0]}`, version: state.month.version }));
    expect(extra.status).toBe(200);
    const { version } = await extra.json();
    const approved = await post({ action: "approve", version });
    expect(await approved.json()).toMatchObject({ status: "approved" });
    const month = await query<{ version: number }>("select version from app.scale_months where year=$1 and month=3", [year]);
    expect((await post({ action: "publish", version: month.rows[0].version })).status).toBe(200);
    current.actor = worker;
    expect((await post({ action: "regenerate" })).status).toBe(403);

    // Trabalhador fixo: fica em todas as segundas ao gerar de novo; trabalhador comum não marca; desmarcar libera.
    const fixed = await import("@/app/api/doutrina/scale/fixed/route");
    const pick = await query<{ id: string }>("select w.id from app.workers w where w.full_name = 'Escala 07'");
    const workerId = pick.rows[0].id;
    expect((await fixed.POST(json("POST", { key: "1|0|0|0", worker_id: workerId }))).status).toBe(403);
    current.actor = coordinator;
    await owner((client) => client.query("delete from app.scale_fixed_assignments where dow = 1 and section_index = 0 and role_index = 0 and position = 0"));
    // Na 2ª segunda ele está em outra atividade (passista): o fixo tem prioridade, sai de lá e entra na linha fixada.
    const secondMonday = (await import("@/lib/doutrina-scale")).monthDays(ym, 1)[1];
    const setSlot = (key: string, value: string) => owner((client) => client.query(
      `update app.scale_assignments a set slot_value = $3, worker_id = nullif(substr($3, 3), '')::uuid
         from app.scale_months m where m.id = a.scale_month_id and m.year = $1 and m.month = 3 and a.slot_key = $2`, [year, key, value]));
    await setSlot(`1|0|0|${secondMonday}|0`, "");
    await setSlot(`1|0|1|${secondMonday}|0`, `w:${workerId}`);
    const marked = await fixed.POST(json("POST", { key: "1|0|0|0", worker_id: workerId, month: ym }));
    expect(marked.status).toBe(201);
    // Fixar já preenche a linha inteira do mês aberto, sem gerar de novo.
    const applied = await query<{ worker_id: string }>(
      `select a.worker_id from app.scale_assignments a join app.scale_months m on m.id = a.scale_month_id
        where m.year = $1 and m.month = 3 and a.slot_key like '1|0|0|%|0'`, [year]);
    const { busyDays, movedDays } = await marked.json();
    expect(busyDays).toEqual([]);
    expect(movedDays).toContain(secondMonday);
    expect(applied.rows.length).toBeGreaterThan(3);
    expect(applied.rows.every((r) => r.worker_id === workerId)).toBe(true);
    const freed = await query<{ slot_value: string }>(
      `select a.slot_value from app.scale_assignments a join app.scale_months m on m.id = a.scale_month_id
        where m.year = $1 and m.month = 3 and a.slot_key = $2`, [year, `1|0|1|${secondMonday}|0`]);
    expect(freed.rows[0].slot_value).toBe("");
    expect((await fixed.POST(json("POST", { key: "1|0|1|0", worker_id: workerId }))).status).toBe(409);
    const v = await query<{ version: number }>("select version from app.scale_months where year=$1 and month=3", [year]);
    expect((await post({ action: "regenerate", version: v.rows[0].version })).status).toBe(200);
    const mondays = await query<{ worker_id: string }>(
      `select a.worker_id from app.scale_assignments a join app.scale_months m on m.id = a.scale_month_id
        where m.year = $1 and m.month = 3 and a.slot_key like '1|0|0|%|0'`, [year]);
    expect(mondays.rows.length).toBeGreaterThan(3);
    expect(mondays.rows.every((r) => r.worker_id === workerId)).toBe(true);
    expect((await fixed.DELETE(json("DELETE", { key: "1|0|0|0" }))).status).toBe(200);
    expect((await fixed.DELETE(json("DELETE", { key: "1|0|0|0" }))).status).toBe(404);

    // Roteiro ESE: escolher o 070 na 1ª quarta coloca 071, 072… nas quartas seguintes da mesma linha.
    const { TEMPLATES, monthDays } = await import("@/lib/doutrina-scale");
    const si = TEMPLATES[3].findIndex((s) => s.s === "ESE");
    const ri = TEMPLATES[3][si].r.findIndex(([, type]) => type === "STUDY");
    const wednesdays = monthDays(ym, 3);
    const rots = await query<{ id: string; code: string }>(
      "select id, code from app.studies where department_key = 'doutrina' and study_type = 'ESE' and active and code like 'ROT. 07_' order by code");
    const byCode = new Map(rots.rows.map((r) => [r.code, r.id]));
    const v2 = await query<{ version: number }>("select version from app.scale_months where year=$1 and month=3", [year]);
    const chosen = await scale.PATCH(json("PATCH", { month: ym, key: `3|${si}|${ri}|${wednesdays[0]}|0`, value: `t:${byCode.get("ROT. 070")}`, version: v2.rows[0].version }));
    expect(chosen.status).toBe(200);
    expect((await chosen.json()).sequenced).toEqual(wednesdays.slice(1));
    const row = await query<{ slot_key: string; study_id: string; edited: boolean }>(
      `select a.slot_key, a.study_id, a.edited from app.scale_assignments a join app.scale_months m on m.id = a.scale_month_id
        where m.year = $1 and m.month = 3 and a.slot_key like $2`, [year, `3|${si}|${ri}|%|0`]);
    const studyOn = new Map(row.rows.map((r) => [Number(r.slot_key.split("|")[3]), r.study_id]));
    wednesdays.forEach((day, i) => expect(studyOn.get(day)).toBe(byCode.get(`ROT. 07${i}`)));
  });

  it("RN-ESC-001: Mediúnica só numa reunião (quarta ou sexta) da semana, mesmo virando o ano, salvo autorização", async () => {
    const scale = await import("@/app/api/doutrina/scale/route");
    const { monthDays } = await import("@/lib/doutrina-scale");
    // Ano em que a quarta cai em dezembro e a sexta da mesma semana em janeiro (1º de janeiro numa quinta ou sexta).
    let year = 2040 + Math.floor(Math.random() * 40);
    while (![4, 5].includes(new Date(Date.UTC(year + 1, 0, 1)).getUTCDay())) year += 1;
    const dec = `${year}-12`;
    const jan = `${year + 1}-01`;
    const fri = monthDays(jan, 5)[0];
    const wed = new Date(Date.UTC(year + 1, 0, fri - 2)).getUTCDate();
    await owner((client) => client.query(
      "delete from app.scale_months where department_key = 'doutrina' and ((year = $1 and month = 12) or (year = $2 and month = 1))", [year, year + 1]));
    current.actor = coordinator;

    // Geração nas duas ordens: janeiro primeiro, depois dezembro (que precisa olhar a sexta de janeiro).
    expect((await scale.POST(json("POST", { month: jan, action: "generate" }))).status).toBe(200);
    expect((await scale.POST(json("POST", { month: dec, action: "generate" }))).status).toBe(200);
    const clashes = await query<{ n: number }>(
      `select count(*)::int as n from (
         select a.worker_id from app.scale_assignments a join app.scale_months m on m.id = a.scale_month_id
          where m.status <> 'deleted' and a.worker_id is not null and a.role_label like 'MEDIÚNICA → %'
            and extract(isodow from a.work_date) in (3, 5) and a.work_date between $1::date and $2::date
          group by a.worker_id, date_trunc('week', a.work_date) having count(distinct a.work_date) > 1) t`,
      [`${year}-12-01`, `${year + 1}-01-31`]);
    expect(clashes.rows[0].n).toBe(0);

    // Troca manual na sexta de janeiro com quem é psicofônico na quarta de dezembro: recusada pela rota.
    const slot = (ym: string, key: string) => query<{ slot_value: string; worker_id: string | null }>(
      `select a.slot_value, a.worker_id from app.scale_assignments a join app.scale_months m on m.id = a.scale_month_id
        where m.department_key = 'doutrina' and m.year = $1 and m.month = $2 and a.slot_key = $3`,
      [Number(ym.slice(0, 4)), Number(ym.slice(5)), key]);
    const onWed = (await slot(dec, `3|7|2|${wed}|0`)).rows[0].worker_id!;
    const version = async (ym: string) => (await query<{ version: number }>(
      "select version from app.scale_months where department_key = 'doutrina' and year = $1 and month = $2", [Number(ym.slice(0, 4)), Number(ym.slice(5))])).rows[0].version;
    // Tira a pessoa da sexta (qualquer função), para olhar só a regra da semana.
    await owner((client) => client.query(
      `update app.scale_assignments a set slot_value = '', worker_id = null from app.scale_months m
        where m.id = a.scale_month_id and m.year = $1 and m.month = 1 and a.work_date = $2::date and a.worker_id = $3`,
      [year + 1, `${year + 1}-01-${String(fri).padStart(2, "0")}`, onWed]));
    const denied = await scale.PATCH(json("PATCH", { month: jan, key: `5|3|2|${fri}|0`, value: `w:${onWed}`, version: await version(jan) }));
    expect(denied.status).toBe(409);
    expect((await denied.json()).error).toMatch(/^Este trabalhador já está escalado na Mediúnica de quarta-feira \(\d\d\/12\) desta semana\. .*autorização da Doutrina/);
    // GET informa a quarta de dezembro como semana vizinha (para as cores da tela).
    const state = await (await scale.GET(json("GET", undefined, `https://app.test/x?month=${jan}`))).json();
    expect(state.outside).toContainEqual({ date: `${year}-12-${String(wed).padStart(2, "0")}`, workerId: onWed, role: "PSICOF." });

    // Barreira do banco: nem por acesso direto.
    const setSlot = (ym: string, key: string, value: string) => owner((client) => client.query(
      `update app.scale_assignments a set slot_value = $4, worker_id = nullif(substr($4, 3), '')::uuid
         from app.scale_months m where m.id = a.scale_month_id and m.department_key = 'doutrina' and m.year = $1 and m.month = $2 and a.slot_key = $3`,
      [Number(ym.slice(0, 4)), Number(ym.slice(5)), key, value]));
    // Dirigente, passista e psicofônico: as três linhas da Mediúnica.
    for (const ri of [0, 1, 2]) {
      await expect(setSlot(jan, `5|3|${ri}|${fri}|0`, `w:${onWed}`)).rejects.toMatchObject({ code: "LB409", message: expect.stringMatching(/quarta-feira \(\d\d\/12\) desta semana/) });
    }
    // Autorização da Doutrina (mesma transação da rota): entra, fica registrada e some quando a pessoa sai de uma das reuniões.
    const auths = () => query<{ reason: string }>("select reason from app.scale_week_authorizations where worker_id = $1", [onWed]);
    const allowed = await scale.PATCH(json("PATCH", { month: jan, key: `5|3|2|${fri}|0`, value: `w:${onWed}`, version: await version(jan), authorize: "Falta de médium" }));
    expect(allowed.status).toBe(200);
    expect((await auths()).rows).toEqual([{ reason: "Falta de médium" }]);
    expect((await (await scale.GET(json("GET", undefined, `https://app.test/x?month=${dec}`))).json()).authorizations).toHaveLength(1);
    expect((await scale.PATCH(json("PATCH", { month: jan, key: `5|3|2|${fri}|0`, value: "", version: await version(jan) }))).status).toBe(200);
    expect((await auths()).rows).toEqual([]);
    expect((await scale.PATCH(json("PATCH", { month: jan, key: `5|3|2|${fri}|0`, value: `w:${onWed}`, version: await version(jan) }))).status).toBe(409);
    // Grupo do Passe na sexta: permitido (a exclusividade é só da Mediúnica).
    await setSlot(jan, `5|4|1|${fri}|0`, `w:${onWed}`);
    // Duas funções na mesma data: barrado.
    await expect(setSlot(jan, `5|0|0|${fri}|0`, `w:${onWed}`)).rejects.toMatchObject({ code: "LB409", message: expect.stringMatching(/nesta data/) });
    await setSlot(jan, `5|4|1|${fri}|0`, "");
    // Excluir a escala de dezembro libera a sexta de janeiro (a disponibilidade é recalculada).
    expect((await scale.POST(json("POST", { month: dec, action: "delete", version: await version(dec) }))).status).toBe(200);
    await setSlot(jan, `5|3|2|${fri}|0`, `w:${onWed}`);
    expect((await slot(jan, `5|3|2|${fri}|0`)).rows[0].worker_id).toBe(onWed);
  });

  it("recesso: marca o dia, tira quem estava escalado, a geração respeita e dá para tirar", async () => {
    const scale = await import("@/app/api/doutrina/scale/route");
    const recess = await import("@/app/api/doutrina/scale/recess/route");
    const { monthDays } = await import("@/lib/doutrina-scale");
    const year = 2040 + Math.floor(Math.random() * 40);
    const ym = `${year}-07`;
    const day = monthDays(ym, 5)[1];
    const date = `${ym}-${String(day).padStart(2, "0")}`;
    await owner(async (client) => {
      await client.query("delete from app.scale_months where department_key = 'doutrina' and year = $1 and month = 7", [year]);
      await client.query("delete from app.scale_recess where recess_date between $1::date and $2::date", [`${ym}-01`, `${ym}-31`]);
    });
    current.actor = coordinator;
    expect((await scale.POST(json("POST", { month: ym, action: "generate" }))).status).toBe(200);
    const onDay = () => query<{ n: number; filled: number }>(
      `select count(*)::int as n, count(a.worker_id)::int + count(a.speaker_id)::int as filled from app.scale_assignments a
         join app.scale_months m on m.id = a.scale_month_id where m.department_key = 'doutrina' and m.year = $1 and m.month = 7 and a.work_date = $2::date`,
      [year, date]);
    expect((await onDay()).rows[0].filled).toBeGreaterThan(0);

    // Trabalhador comum não marca recesso.
    current.actor = worker;
    expect((await recess.PUT(json("PUT", { date, kind: "recesso" }))).status).toBe(403);
    current.actor = coordinator;
    const marked = await recess.PUT(json("PUT", { date, kind: "recesso" }));
    expect(marked.status).toBe(200);
    expect((await marked.json()).cleared).toBeGreaterThan(0);
    expect((await onDay()).rows[0]).toMatchObject({ filled: 0 });
    const state = await (await scale.GET(json("GET", undefined, `https://app.test/x?month=${ym}`))).json();
    expect(state.recess).toEqual([{ date, kind: "recesso" }]);
    expect(state.month.status).toBe("in_review");

    // Trocar o recesso por um evento da casa: o dia continua sem ninguém e só muda o nome.
    const event = await recess.PUT(json("PUT", { date, kind: "encerramento_evangelizacao" }));
    expect(event.status).toBe(200);
    expect(await event.json()).toMatchObject({ kind: "encerramento_evangelizacao", cleared: 0 });
    const renamed = await (await scale.GET(json("GET", undefined, `https://app.test/x?month=${ym}`))).json();
    expect(renamed.recess).toEqual([{ date, kind: "encerramento_evangelizacao" }]);
    expect((await recess.PUT(json("PUT", { date, kind: "festa" }))).status).toBe(400);
    // O banco só aceita os tipos conhecidos.
    await expect(owner((client) => client.query("update app.scale_recess set kind = 'festa' where recess_date = $1::date", [date])))
      .rejects.toMatchObject({ code: "23514" });

    // Gerar de novo não escala ninguém no recesso; a edição é recusada.
    expect((await scale.POST(json("POST", { month: ym, action: "regenerate", version: renamed.month.version }))).status).toBe(200);
    expect((await onDay()).rows[0]).toMatchObject({ filled: 0 });
    const regenerated = await (await scale.GET(json("GET", undefined, `https://app.test/x?month=${ym}`))).json();
    const anyWorker = regenerated.options.workers[0].id;
    const denied = await scale.PATCH(json("PATCH", { month: ym, key: `5|0|0|${day}|0`, value: `w:${anyWorker}`, version: regenerated.month.version }));
    expect(denied.status).toBe(409);

    // Tirar o recesso: o dia volta com as posições vazias para preencher.
    expect((await recess.PUT(json("PUT", { date, kind: null }))).status).toBe(200);
    const after = await (await scale.GET(json("GET", undefined, `https://app.test/x?month=${ym}`))).json();
    expect(after.recess).toEqual([]);
    expect((await onDay()).rows[0].n).toBeGreaterThan(0);
    // Data sem atividade (terça) é recusada.
    const tuesday = `${ym}-${String(monthDays(ym, 5)[0] + 4).padStart(2, "0")}`;
    expect((await recess.PUT(json("PUT", { date: tuesday, kind: "recesso" }))).status).toBe(400);
  });

  it("Infância: matrícula, turma, chamada e cronograma", async () => {
    const students = await import("@/app/api/evangelizandos/route");
    const attendance = await import("@/app/api/education/[department]/attendance/route");
    const schedule = await import("@/app/api/education/[department]/schedule/route");
    const plan = await import("@/app/api/education/[department]/plan/route");
    current.actor = coordinator;
    const created = await students.POST(json("POST", { department_key: "infancia", full_name: "Criança Integração", birth_date: "2019-05-10", guardian_name: "Responsável" }));
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const params = { params: Promise.resolve({ department: "infancia" }) };
    const put = await attendance.PUT(json("PUT", { month: "2026-09", entries: [{ evangelizando_id: id, date: "2026-09-06", mark: "P" }] }), params);
    expect(put.status).toBe(200);
    expect((await put.json()).marks.filter((m: { evangelizando_id: string }) => m.evangelizando_id === id)).toEqual([{ evangelizando_id: id, date: "2026-09-06", mark: "P" }]);
    expect((await schedule.PUT(json("PUT", { entries: [{ date: "2026-09-06", group: "1º Ciclo", theme: "Amor ao próximo" }] }), params)).status).toBe(200);
    expect((await schedule.PUT(json("PUT", { entries: [{ date: "2026-09-06", group: "1º Ciclo", objective: "Reconhecer gestos de amor", status: "Realizado" }] }), params)).status).toBe(200);
    const rows = await (await schedule.GET(json("GET", undefined, "https://app.test/x?month=2026-09"), params)).json();
    expect(rows.rows.find((r: { date: string; group: string }) => r.date === "2026-09-06" && r.group === "1º Ciclo")).toMatchObject({ theme: "Amor ao próximo", objective: "Reconhecer gestos de amor", status: "Realizado" });
    const planYear = 2040 + Math.floor(Math.random() * 50);
    // O banco local é reaproveitado entre execuções: começa sem plano para o ano sorteado.
    await owner((client) => client.query("delete from app.education_plan_items where plan_id in (select id from app.education_plans where year = $1)", [planYear]));
    await owner((client) => client.query("delete from app.education_plans where year = $1", [planYear]));
    expect((await plan.PUT(json("PUT", { year: planYear, objective: "o", priorities: "p", expected: "e", notes: "n", version: 0 }), params)).status).toBe(200);
    const saved = await (await plan.GET(json("GET", undefined, `https://app.test/x?year=${planYear}`), params)).json();
    expect(saved.saved).toBe(true);
    expect(saved.items.length).toBeGreaterThanOrEqual(6);
  });

  it("importação v215: simulação, importação idempotente e reversão", async () => {
    const { applyPlan } = await import("@/lib/legacy/importer");
    const { buildPlan } = await import("@/lib/legacy/v215");
    const legacyYear = 2040 + Math.floor(Math.random() * 50);
    const legacyMonth = `${legacyYear}-04`;
    const { monthDays } = await import("@/lib/doutrina-scale");
    const firstFriday = monthDays(legacyMonth, 5)[0];
    await owner((client) => client.query("delete from app.scale_months where department_key = 'doutrina' and year = $1 and month = 4", [legacyYear]));
    // IDs e nomes únicos por rodada: o teste pode rodar de novo no mesmo banco.
    const n = Math.floor(Math.random() * 1e9);
    const workerName = `Legado Um ${n}`;
    const { plan } = buildPlan({
      workers: [{ id: n, name: workerName, functions: ["Passista"], days: [5], active: true, approvalStatus: "Aprovado", departments: ["Doutrina", "Infância"], approvedAt: "2025-01-10" }],
      speakers: [{ id: n + 1, name: `Legado Palestrante ${n}`, active: true }],
      studyFolders: [{ id: "f-ese", name: "ESE", system: true }, { id: `novo-${n}`, name: `Pasta Legado ${n}`, parentId: "f-ese" }],
      studies: [{ id: n + 2, type: "ESE", title: `Estudo Legado ${n}`, folderId: `novo-${n}` }],
      evangelizandos: [{ id: n + 3, dept: "Infância", name: `Criança Legado ${n}`, birth: "2019-02-02", filledDate: "2026-03-01", group: "1º Ciclo", guardian: "Mãe", validThroughYear: 2026 }],
      infanciaClassEvangelizers: { "2º Ciclo": [n] },
      evangelizandoAttendance: { "2026-09": { [n + 3]: { "2026-09-13": "P" } } },
      scales: { [legacyMonth]: { a: { [`5|4|1|${firstFriday}|0`]: `w:${n}`, [`5|1|1|${firstFriday}|0`]: `s:${n + 1}` }, e: {}, status: "Publicada", reviewed: true } }
    });
    const create = (sha: string) => owner((client) => client.query<{ id: string }>(
      "insert into app.legacy_imports (source_version, source_sha256, status, created_by) values (215, $1, 'importing', $2) returning id", [sha, admin.id]
    ));

    // Simulação: executa e desfaz.
    await expect(transaction(async (client) => {
      const importId = (await client.query<{ id: string }>("insert into app.legacy_imports (source_version, source_sha256, status, created_by) values (215, 'dry', 'validating', $1) returning id", [admin.id])).rows[0].id;
      const result = await applyPlan(client, importId, plan, admin);
      expect(result.report.worker).toEqual({ created: 1, skipped: 0 });
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect((await query("select 1 from app.workers where full_name = $1", [workerName])).rowCount).toBe(0);

    const importId = (await create(randomUUID().replaceAll("-", "").padEnd(64, "0"))).rows[0].id;
    const first = await transaction((client) => applyPlan(client, importId, plan, admin));
    expect(first.report).toMatchObject({
      worker: { created: 1 }, speaker: { created: 1 }, study: { created: 1 }, evangelizando: { created: 1 },
      group_evangelizer: { created: 1 }, evangelizando_attendance: { created: 1 }, scale_month: { created: 1 }
    });
    expect(first.report.study_folder).toEqual({ created: 1, skipped: 1 });
    await owner((client) => client.query("update app.legacy_imports set status='completed' where id=$1", [importId]));

    const second = await transaction((client) => applyPlan(client, importId, plan, admin));
    expect(second.report.worker).toEqual({ created: 0, skipped: 1 });
    expect(second.report.evangelizando).toEqual({ created: 0, skipped: 1 });

    const slot = await query<{ slot_value: string }>(
      "select a.slot_value from app.scale_assignments a join app.scale_months m on m.id = a.scale_month_id where m.year = $1 and m.month = 4 and a.slot_key = $2", [legacyYear, `5|4|1|${firstFriday}|0`]
    );
    expect(slot.rows[0].slot_value).toMatch(/^w:[0-9a-f-]{36}$/);

    const counts = await transaction((client) => client.query<{ counts: Record<string, number> }>("select app.rollback_legacy_import($1, $2) as counts", [importId, admin.id]));
    expect(counts.rows[0].counts).toMatchObject({ worker: 1, speaker: 1, study: 1, evangelizando: 1, scale_month: 1, study_folder: 1 });
    expect((await query("select 1 from app.workers where full_name = $1", [workerName])).rowCount).toBe(0);
    expect((await query("select 1 from app.study_folders where title = 'ESE' and department_key = 'doutrina'")).rowCount).toBe(1);
    expect((await query("select status from app.legacy_imports where id=$1", [importId])).rows[0]).toEqual({ status: "rolled_back" });
  });

  it("limpeza de anexos órfãos e descarte", async () => {
    const { sweepAttachments } = await import("@/lib/attachment-maintenance");
    const fileId = await owner(async (client) => {
      const inserted = await client.query<{ id: string }>(
        `insert into app.attachments (owner_type, owner_id, department_key, filename, mime_type, size_bytes, sha256, chunk_count, status, upload_token_hash, uploaded_by, activated_at)
         values ('study_material_doutrina', $1, null, 'orfao.pdf', 'application/pdf', 5, repeat('a', 64), 1, 'active', '\\x00', $2, now() - interval '2 days') returning id`,
        [randomUUID(), admin.id]
      );
      await client.query("insert into app.attachment_chunks (attachment_id, part_no, size_bytes, sha256, data) values ($1, 0, 5, repeat('b', 64), '\\x0102030405')", [inserted.rows[0].id]);
      return inserted.rows[0].id;
    });
    const result = await transaction((client) => sweepAttachments(client));
    expect(result.orphans).toBeGreaterThanOrEqual(1);
    const row = await query<{ status: string }>("select status from app.attachments where id=$1", [fileId]);
    expect(row.rows[0].status).toBe("deleted");
    expect((await query("select 1 from app.attachment_chunks where attachment_id=$1", [fileId])).rowCount).toBe(0);
  });
  it("acesso por página: biênio vencido corta o diretor e a exceção da matriz vale", async () => {
    const effective = await createActor("membro_efetivo");
    expect(await hasPermission(effective, "department", "read", "patrimonio")).toBe(false);
    await owner((client) => client.query("insert into app.page_grant_overrides (role_key, page_key, level) values ('membro_efetivo','patrimonio','read')"));
    try {
      expect(await hasPermission(effective, "department", "read", "patrimonio")).toBe(true);
      expect(await hasPermission(effective, "department", "update", "patrimonio")).toBe(false);
    } finally {
      await owner((client) => client.query("delete from app.page_grant_overrides where role_key='membro_efetivo'"));
    }
    // Presidente sem biênio vigente perde o acesso (15 dias de tolerância após o fim).
    const outgoing = await createActor("presidente");
    expect(await hasPermission(outgoing, "presidencia", "approve")).toBe(true);
    await owner((client) => client.query(
      "update app.bienniums set starts_on = current_date - 800, ends_on = current_date - 20 where id = (select biennium_id from app.users where id = $1)", [outgoing.id]
    ));
    expect(await hasPermission(outgoing, "presidencia", "approve")).toBe(false);
    expect(await query<{ allowed: boolean }>("select app.user_access_allowed($1) as allowed", [outgoing.id]).then((r) => r.rows[0].allowed)).toBe(false);
  });

  it("patrimônio: cadastro, memorando de baixa e decisão da Diretoria", async () => {
    const list = await import("@/app/api/r/[resource]/route");
    const disposals = await import("@/app/api/patrimonio/baixas/route");
    const decide = await import("@/app/api/patrimonio/baixas/[id]/route");
    const patrimony = await createActor("coordenador", ["patrimonio"]);
    current.actor = patrimony;
    const resource = { params: Promise.resolve({ resource: "patrimonio-bens" }) };
    const tombamento = `PAT-${randomUUID().slice(0, 8)}`;
    const ficha = { tombamento, condition: "Usado", description: "Cadeira do salão", department_key: "patrimonio", entry_date: "2020-05-10", value_cents: 15000, location: "Salão", responsible: "Ana", notes: "" };
    const created = await list.POST(json("POST", ficha), resource);
    expect(created.status).toBe(201);
    const assetId = (await created.json()).id as string;
    // Tombamento repetido (com espaços e caixa diferente) é recusado.
    const duplicated = await list.POST(json("POST", { ...ficha, tombamento: ` ${tombamento.toLowerCase()} ` }), resource);
    expect(duplicated.status).toBe(409);

    const version = (await query<{ version: number }>("select version from app.patrimony_assets where id=$1", [assetId])).rows[0].version;
    const memo = await disposals.POST(json("POST", { asset_id: assetId, asset_version: version, request_date: "2026-09-10", reason: "Assento quebrado.", destination: "Descarte" }));
    expect(memo.status).toBe(201);
    const { id: memoId, number } = await memo.json();
    expect(number).toMatch(/^PAT-BAIXA-2026-\d{4}$/);
    // Um pendente por bem.
    expect((await disposals.POST(json("POST", { asset_id: assetId, asset_version: version, request_date: "2026-09-11", reason: "Outro" }))).status).toBe(409);

    // Coordenador do Patrimônio não decide.
    const memoParams = { params: Promise.resolve({ id: memoId }) };
    expect((await decide.POST(json("POST", { action: "decide", version: 1, decision: "approved", decision_date: "2026-09-12", disposal_date: "2026-09-12" }), memoParams)).status).toBe(403);

    current.actor = president;
    const approved = await decide.POST(json("POST", { action: "decide", version: 1, decision: "approved", decision_date: "2026-09-12", disposal_date: "2026-09-12", reference: "Ata 5/2026", notes: "" }), memoParams);
    expect(approved.status).toBe(200);
    const asset = await query<{ disposal_date: string }>("select to_char(disposal_date,'YYYY-MM-DD') as disposal_date from app.patrimony_assets where id=$1", [assetId]);
    expect(asset.rows[0].disposal_date).toBe("2026-09-12");
    expect((await query("select 1 from app.audit_events where entity_id=$1 and action like 'Diretoria autorizou%'", [memoId])).rowCount).toBe(1);
    // Decisão repetida não passa.
    expect((await decide.POST(json("POST", { action: "decide", version: 2, decision: "rejected", decision_date: "2026-09-13", notes: "x" }), memoParams)).status).toBe(409);
  });

  it("ordens de serviço: departamento abre, Patrimônio atende e cada um vê só o que pode", async () => {
    const orders = await import("@/app/api/patrimonio/os/route");
    const act = await import("@/app/api/patrimonio/os/[id]/route");
    const patrimony = await createActor("coordenador", ["patrimonio"]);
    const events = await createActor("coordenador", ["eventos"]);
    const os = { department_key: "doutrina", kind: "Conserto", priority: "Urgente", title: "Trocar a lâmpada da sala 2", description: "Sala sem luz.", location: "Sala 2" };

    // Trabalhador só consulta; coordenador abre pelo próprio departamento.
    current.actor = worker;
    expect((await orders.POST(json("POST", os))).status).toBe(403);
    current.actor = coordinator;
    expect((await orders.POST(json("POST", { ...os, department_key: "eventos" }))).status).toBe(403);
    const created = await orders.POST(json("POST", os));
    expect(created.status).toBe(201);
    const { id, number } = await created.json();
    expect(number).toMatch(/^OS-\d{4}-\d{4}$/);
    const params = { params: Promise.resolve({ id }) };
    // Quem abriu não muda a situação.
    expect((await act.POST(json("POST", { action: "status", version: 1, status: "in_progress" }), params)).status).toBe(403);

    // Outro departamento não enxerga; o Patrimônio enxerga tudo.
    current.actor = events;
    expect((await (await orders.GET(json("GET"))).json()).orders.some((o: { id: string }) => o.id === id)).toBe(false);
    expect((await act.POST(json("POST", { action: "note", version: 1, note: "Oi" }), params)).status).toBe(404);
    current.actor = patrimony;
    expect((await (await orders.GET(json("GET"))).json()).orders.some((o: { id: string }) => o.id === id)).toBe(true);
    expect((await act.POST(json("POST", { action: "status", version: 1, status: "in_progress", note: "Vamos amanhã." }), params)).status).toBe(200);
    expect((await act.POST(json("POST", { action: "status", version: 1, status: "done", note: "Feito." }), params)).status).toBe(409);

    // Já começou: o departamento não cancela, mas escreve posição.
    current.actor = coordinator;
    expect((await act.POST(json("POST", { action: "cancel", version: 2, note: "Desistimos." }), params)).status).toBe(409);
    expect((await act.POST(json("POST", { action: "note", version: 2, note: "A chave fica na secretaria." }), params)).status).toBe(200);

    current.actor = patrimony;
    expect((await act.POST(json("POST", { action: "status", version: 3, status: "done", note: "Lâmpada trocada." }), params)).status).toBe(200);
    const mine = (await (await orders.GET(json("GET", undefined, "https://app.test/x?department=doutrina"))).json()).orders.find((o: { id: string }) => o.id === id);
    expect(mine.status).toBe("done");
    expect(mine.updates.map((u: { kind: string }) => u.kind)).toEqual(["created", "status", "note", "status"]);
    expect((await act.POST(json("POST", { action: "note", version: 4, note: "Mais uma." }), params)).status).toBe(409);
    expect((await query("select 1 from app.audit_events where entity_id=$1 and entity_type='patrimonio-os'", [id])).rowCount).toBe(4);
    await expect(query("delete from app.service_order_updates where order_id=$1", [id])).rejects.toThrow(/permission denied/);

    // Fotos: quem abriu envia enquanto a OS está aberta; outro departamento nem enxerga; OS encerrada não recebe mais.
    const init = await import("@/app/api/attachments/init/route");
    const files = await import("@/app/api/attachments/route");
    const photo = (ownerId: string) => ({ ownerType: "service_order", ownerId, filename: "foto-1.jpg", mimeType: "image/jpeg", sizeBytes: 1000, sha256: "a".repeat(64), kind: "photo" });
    current.actor = coordinator;
    const second = await (await orders.POST(json("POST", { ...os, title: "Consertar a torneira" }))).json();
    const started = await init.POST(json("POST", photo(second.id)));
    expect(started.status).toBe(201);
    const stored = await query<{ department_key: string }>("select department_key from app.attachments where id=$1", [(await started.json()).id]);
    expect(stored.rows[0].department_key).toBe("doutrina");
    expect((await init.POST(json("POST", photo(id)))).status).toBe(409);
    expect((await files.GET(json("GET", undefined, `https://app.test/x?ownerType=service_order&ownerId=${second.id}`))).status).toBe(200);
    current.actor = events;
    expect((await init.POST(json("POST", photo(second.id)))).status).toBe(404);
    expect((await files.GET(json("GET", undefined, `https://app.test/x?ownerType=service_order&ownerId=${second.id}`))).status).toBe(404);
    current.actor = patrimony;
    expect((await init.POST(json("POST", { ...photo(second.id), sha256: "b".repeat(64) }))).status).toBe(201);
  });

  it("escala de limpeza: domingo, repetição no ano e taxa de serviço", async () => {
    const roster = await import("@/app/api/patrimonio/limpeza/route");
    const item = await import("@/app/api/patrimonio/limpeza/[id]/route");
    const patrimony = await createActor("coordenador", ["patrimonio"]);
    current.actor = patrimony;
    const workerId = await owner(async (client) => {
      const inserted = await client.query<{ id: string }>("insert into app.workers (full_name, status) values ($1,'active') returning id", [`Limpeza ${randomUUID().slice(0, 6)}`]);
      await client.query("insert into app.worker_departments (worker_id, department_key) values ($1,'patrimonio')", [inserted.rows[0].id]);
      return inserted.rows[0].id;
    });
    // Sábado é recusado; domingo de recesso também.
    expect((await roster.POST(json("POST", { clean_date: "2026-03-07", worker_ids: [workerId], status: "scheduled" }))).status).toBe(400);
    expect((await roster.POST(json("POST", { clean_date: "2026-01-04", worker_ids: [workerId], status: "scheduled" }))).status).toBe(400);
    const first = await roster.POST(json("POST", { clean_date: "2026-03-08", worker_ids: [workerId], status: "scheduled" }));
    expect(first.status).toBe(201);
    const rosterId = (await first.json()).ids[0] as string;
    // Mesmo trabalhador no mesmo domingo: recusado.
    expect((await roster.POST(json("POST", { clean_date: "2026-03-08", worker_ids: [workerId], status: "scheduled" }))).status).toBe(409);
    // Repetição no mesmo ano pede confirmação e depois é registrada.
    const repeat = await roster.POST(json("POST", { clean_date: "2026-03-15", worker_ids: [workerId], status: "scheduled" }));
    expect(repeat.status).toBe(409);
    expect((await repeat.json()).code).toBe("CLEANING_REPEAT");
    const kept = await roster.POST(json("POST", { clean_date: "2026-03-15", worker_ids: [workerId], status: "scheduled", keep_repeats: true }));
    expect(kept.status).toBe(201);
    expect((await query("select 1 from app.cleaning_conflict_decisions where worker_id=$1 and year=2026", [workerId])).rowCount).toBe(1);

    // Taxa de serviço: R$ 50,00 e recebimento com data e forma.
    const itemParams = { params: Promise.resolve({ id: rosterId }) };
    const base = { clean_date: "2026-03-08", worker_id: workerId, status: "fee", keep_repeats: true };
    expect((await item.PATCH(json("PATCH", { ...base, version: 1, payment_status: "paid", payment_date: "2026-03-09" }), itemParams)).status).toBe(400);
    expect((await item.PATCH(json("PATCH", { ...base, version: 1, payment_status: "paid", payment_date: "2026-03-09", payment_method: "PIX", payment_reference: "e2e" }), itemParams)).status).toBe(200);
    const row = await query<{ fee_cents: number; payment_status: string }>("select fee_cents, payment_status from app.cleaning_roster where id=$1", [rosterId]);
    expect(row.rows[0]).toEqual({ fee_cents: 5000, payment_status: "paid" });
    // Recebido trava alteração da escala até voltar para pendente com motivo.
    expect((await item.PATCH(json("PATCH", { ...base, version: 2, status: "done", payment_status: "paid" }), itemParams)).status).toBe(400);
    expect((await item.PATCH(json("PATCH", { ...base, version: 2, payment_status: "pending" }), itemParams)).status).toBe(400);
    expect((await item.PATCH(json("PATCH", { ...base, version: 2, payment_status: "pending", reason: "Estorno do PIX." }), itemParams)).status).toBe(200);
  });
  it("setores sociais: cada perfil lança apenas no próprio livro caixa", async () => {
    const list = await import("@/app/api/r/[resource]/route");
    const brecho = await createActor("brecho");
    const clube = await createActor("clube_maes");
    const brechoParams = { params: Promise.resolve({ resource: "brecho-caixa" }) };
    const clubeParams = { params: Promise.resolve({ resource: "clube-maes-caixa" }) };
    const entry = { entry_date: "2026-09-10", direction: "Entrada", description: "Bazar de setembro", category: "Vendas", amount_cents: 12500, payment_method: "PIX", quantity: 3, notes: "" };

    current.actor = brecho;
    expect((await list.POST(json("POST", entry), brechoParams)).status).toBe(201);
    expect((await list.POST(json("POST", entry), clubeParams)).status).toBe(403);

    current.actor = clube;
    expect((await list.POST(json("POST", { ...entry, description: "Enxovais doados" }), clubeParams)).status).toBe(201);
    expect((await list.POST(json("POST", entry), brechoParams)).status).toBe(403);
    // A lista de cada setor mostra apenas os próprios lançamentos.
    const clubeRows = await (await list.GET(json("GET", undefined, "https://app.test/x"), clubeParams)).json();
    expect(clubeRows.records.every((r: { description: string }) => r.description !== "Bazar de setembro")).toBe(true);
    expect(clubeRows.records.some((r: { description: string }) => r.description === "Enxovais doados")).toBe(true);

    // A coordenação da Assistência enxerga e lança nos dois setores.
    current.actor = await createActor("coordenador", ["assistencia_social"]);
    const both = await (await list.GET(json("GET", undefined, "https://app.test/x"), brechoParams)).json();
    expect(both.capabilities).toEqual({ create: true, update: true, delete: true });
    expect(both.records.some((r: { description: string }) => r.description === "Bazar de setembro")).toBe(true);
  });
  it("tesouraria: lançamento, fechamento do mês e liberação ao Conselho Fiscal", async () => {
    const resource = await import("@/app/api/r/[resource]/route");
    const monthRoute = await import("@/app/api/tesouraria/mes/route");
    const treasurer = await createActor("tesoureiro");
    current.actor = treasurer;
    const entries = { params: Promise.resolve({ resource: "tesouraria-lancamentos" }) };
    const month = `19${20 + Math.floor(Math.random() * 60)}-0${1 + Math.floor(Math.random() * 9)}`; // mês passado: a data do lançamento não pode ser futura
    const entry = { entry_date: `${month}-10`, account_code: "1.01.01", description: "Contribuição de setembro", amount_cents: 15000,
      cost_center: "Institucional / Administração", payment_method: "PIX", fund_source: "Banco", reference: "", notes: "" };
    expect((await resource.POST(json("POST", entry), entries)).status).toBe(201);
    // Conta sintética não recebe lançamento.
    const parent = await resource.POST(json("POST", { ...entry, account_code: "1.01" }), entries);
    expect(parent.status).toBe(400);
    expect((await parent.json()).error).toMatch(/analítica/);
    expect((await resource.POST(json("POST", { ...entry, account_code: "2.02.01", description: "Energia", amount_cents: 8990, fund_source: "Caixa" }), entries)).status).toBe(201);

    const summary = await (await monthRoute.GET(json("GET", undefined, `https://app.test/x?month=${month}`))).json();
    // O saldo anterior acumula meses passados do banco de teste; o resultado do mês é o que importa aqui.
    expect(summary.totals).toMatchObject({ income: 15000, expense: 8990 });
    expect(summary.totals.closing).toBe(summary.totals.opening + 6010);
    expect(summary.status).toBe("Aberto");

    // O Conselho só recebe a competência depois do fechamento (que já libera, como no mock).
    const reviews = { params: Promise.resolve({ resource: "conselho-analises" }) };
    // Contribuição da grade entra como receita do mês, sem lançamento manual.
    const contributions = await import("@/app/api/tesouraria/contribuicoes/route");
    const contributor = await owner(async (client) => {
      const inserted = await client.query<{ id: string }>(
        "insert into app.workers (full_name, status, contribution_cents, contribution_due_day) values ($1,'active',5000,5) returning id",
        [`Contribuinte ${randomUUID().slice(0, 6)}`]
      );
      return inserted.rows[0].id;
    });
    const grid = await (await contributions.GET(json("GET", undefined, `https://app.test/x?month=${month}`))).json();
    expect(grid.rows.find((r: { worker_id: string }) => r.worker_id === contributor)).toMatchObject({ expected_cents: "5000", paid_cents: "0" });
    // Recebido exige data e forma.
    expect((await contributions.POST(json("POST", { reference_month: month, worker_id: contributor, expected_cents: 5000, paid_cents: 5000 }))).status).toBe(400);
    expect((await contributions.POST(json("POST", {
      reference_month: month, worker_id: contributor, expected_cents: 5000, paid_cents: 5000,
      paid_date: `${month}-05`, payment_method: "PIX", reference: "", notes: ""
    }))).status).toBe(200);
    const withContribution = await (await monthRoute.GET(json("GET", undefined, `https://app.test/x?month=${month}`))).json();
    expect(withContribution.totals.income).toBe(20000);
    expect(withContribution.contributions).toMatchObject({ total: 5000, paidCount: 1 });

    const review = { reference_month: month, status: "Em análise", review_date: todayIso(), reviewers: "Conselho", analysis: "Conferindo", opinion: "" };
    const council = await createActor("conselheiro_fiscal");
    current.actor = council;
    expect((await resource.POST(json("POST", review), reviews)).status).toBe(400);

    current.actor = treasurer;
    expect((await monthRoute.POST(json("POST", { month, action: "close" }))).status).toBe(200);
    // Mês fechado não recebe lançamento novo.
    const blocked = await resource.POST(json("POST", { ...entry, description: "Atrasado" }), entries);
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).code).toBe("MONTH_CLOSED");

    // A Tesouraria não escreve parecer; o Conselho sim, e só um por competência.
    expect((await resource.POST(json("POST", review), reviews)).status).toBe(403);
    current.actor = council;
    const created = await resource.POST(json("POST", review), reviews);
    expect(created.status).toBe(201);
    const reviewId = (await created.json()).id as string;
    expect((await resource.POST(json("POST", review), reviews)).status).toBe(409);

    // Com parecer só "em análise", a Tesouraria ainda reabre — e o parecer sai da pauta.
    current.actor = treasurer;
    const reopened = await monthRoute.POST(json("POST", { month, action: "reopen", notes: "Faltou um comprovante." }));
    expect(reopened.status).toBe(200);
    expect(await reopened.json()).toMatchObject({ status: "Aberto", pulledReview: true });
    expect((await query("select 1 from app.fiscal_reviews where id=$1 and archived_at is not null", [reviewId])).rowCount).toBe(1);

    // Depois da decisão do Conselho, o caixa não reabre mais.
    expect((await monthRoute.POST(json("POST", { month, action: "close" }))).status).toBe(200);
    current.actor = council;
    const decided = await resource.POST(json("POST", { ...review, status: "Deferido", opinion: "Contas em ordem." }), reviews);
    expect(decided.status).toBe(201);
    const decidedId = (await decided.json()).id as string;
    current.actor = treasurer;
    const refused = await monthRoute.POST(json("POST", { month, action: "reopen", notes: "Tentativa depois da decisão." }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("COUNCIL_DECIDED");

    // Arquivar a decisão trava o parecer.
    const archive = await import("@/app/api/conselho/pareceres/[id]/arquivar/route");
    current.actor = council;
    expect((await archive.POST(json("POST", {}), { params: Promise.resolve({ id: decidedId }) })).status).toBe(200);
    const item = await import("@/app/api/r/[resource]/[id]/route");
    const change = await item.PATCH(json("PATCH", { ...review, status: "Indeferido", version: 2 }), { params: Promise.resolve({ resource: "conselho-analises", id: decidedId }) });
    expect(change.status).toBe(409);
    expect((await change.json()).code).toBe("COUNCIL_ARCHIVED");
  });

  it("extrato bancário: importação sem repetir linhas e conciliação pelo valor", async () => {
    const statement = await import("@/app/api/tesouraria/extrato/route");
    const reconcile = await import("@/app/api/tesouraria/conciliacao/route");
    const resource = await import("@/app/api/r/[resource]/route");
    const treasurer = await createActor("tesoureiro");
    current.actor = treasurer;
    const month = `19${20 + Math.floor(Math.random() * 60)}-1${Math.floor(Math.random() * 2)}`;
    const csv = `Data;Histórico;Valor\n10/${month.slice(5)}/${month.slice(0, 4)};Doação PIX;1.250,00\n15/${month.slice(5)}/${month.slice(0, 4)};Tarifa;-12,90`;
    const first = await statement.POST(json("POST", { reference_month: month, filename: "extrato.csv", format: "CSV", content: csv }));
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ imported: 2, repeated: 0 });
    const again = await statement.POST(json("POST", { reference_month: month, filename: "extrato.csv", format: "CSV", content: csv }));
    expect(await again.json()).toMatchObject({ imported: 0, repeated: 2 });

    const entries = { params: Promise.resolve({ resource: "tesouraria-lancamentos" }) };
    const created = await resource.POST(json("POST", { entry_date: `${month}-10`, account_code: "1.04.02", description: "Doação PIX", amount_cents: 125000,
      cost_center: "Institucional / Administração", payment_method: "PIX", fund_source: "Banco", reference: "", notes: "" }), entries);
    expect(created.status).toBe(201);
    const entryId = (await created.json()).id;

    const lines = (await (await statement.GET(json("GET", undefined, `https://app.test/x?month=${month}`))).json()).lines;
    const donation = lines.find((l: { description: string }) => l.description === "Doação PIX");
    expect(donation.suggestions.map((s: { id: string }) => s.id)).toContain(entryId);
    // Valor diferente não concilia.
    const fee = lines.find((l: { description: string }) => l.description === "Tarifa");
    expect((await reconcile.POST(json("POST", { line_id: fee.id, action: "match", entry_id: entryId }))).status).toBe(400);
    expect((await reconcile.POST(json("POST", { line_id: donation.id, action: "match", entry_id: entryId }))).status).toBe(200);
    expect((await reconcile.POST(json("POST", { line_id: fee.id, action: "ignore", reason: "Tarifa lançada no mês seguinte." }))).status).toBe(200);
    const after = (await (await statement.GET(json("GET", undefined, `https://app.test/x?month=${month}`))).json()).lines;
    expect(after.map((l: { status: string }) => l.status).sort()).toEqual(["ignored", "matched"]);

    // Excluir o extrato do mês apaga as linhas (e a conciliação) e libera importar de novo, até em outro formato.
    const monthUrl = `https://app.test/x?month=${month}`;
    const removed = await statement.DELETE(json("DELETE", undefined, monthUrl));
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ lines: 2, matched: 1, ignored: 1, files: ["extrato.csv"] });
    expect((await (await statement.GET(json("GET", undefined, monthUrl))).json()).lines).toEqual([]);
    expect((await statement.DELETE(json("DELETE", undefined, monthUrl))).status).toBe(404);
    const ofx = `<OFX><STMTTRN><DTPOSTED>${month.replace("-", "")}10<TRNAMT>1250.00<MEMO>Doação PIX<FITID>A1</STMTTRN></OFX>`;
    const reimported = await statement.POST(json("POST", { reference_month: month, filename: "extrato.ofx", format: "OFX", content: ofx }));
    expect(reimported.status).toBe(201);
    expect(await reimported.json()).toMatchObject({ imported: 1, repeated: 0 });
    const audit = await query("select 1 from app.audit_events where action = 'Exclusão de extrato bancário' and details like $1", [`${month} · extrato.csv%`]);
    expect(audit.rowCount).toBe(1);
    // Caixa fechado (liberado ao Conselho Fiscal) não deixa excluir.
    await owner((client) => client.query("insert into app.treasury_months (reference_month, status) values ($1, 'Fechado') on conflict (reference_month) do update set status = 'Fechado'", [month]));
    const closed = await statement.DELETE(json("DELETE", undefined, monthUrl));
    expect(closed.status).toBe(409);
    expect((await closed.json()).code).toBe("MONTH_CLOSED");
  });

  it("extrato bancário: concilia direto pelo extrato — lança a despesa, liga o Pix à contribuição e recusa o lado errado", async () => {
    const statement = await import("@/app/api/tesouraria/extrato/route");
    const reconcile = await import("@/app/api/tesouraria/conciliacao/route");
    const contributions = await import("@/app/api/tesouraria/contribuicoes/route");
    const resource = await import("@/app/api/r/[resource]/route");
    current.actor = await createActor("tesoureiro");
    // Anos 2010 (os outros testes do caixa usam 19xx e fecham o mês).
    const year = 2010 + Math.floor(Math.random() * 10);
    const mm = String(1 + Math.floor(Math.random() * 12)).padStart(2, "0");
    const month = `${year}-${mm}`;
    const tag = randomUUID().slice(0, 6);
    const worker = await owner(async (client) => (await client.query<{ id: string }>(
      "insert into app.workers (full_name, status, contribution_cents) values ($1,'active',5000) returning id", [`Katia ${tag} dos Santos`]
    )).rows[0].id);
    const csv = ["Data;Histórico;Valor;Documento",
      `03/${mm}/${year};Pix - Recebido 03/${mm} 09:02 69865000253 KATIA DOS SANT;50,00;D1`,
      `03/${mm}/${year};Tarifa Pix Enviado Tar. agrupadas;-10,00;D2`,
      `04/${mm}/${year};Pix - Recebido 04/${mm} 10:00 OUTRA PESSOA;80,00;D3`].join("\n");
    expect((await statement.POST(json("POST", { reference_month: month, filename: "extrato.csv", format: "CSV", content: csv }))).status).toBe(201);
    const url = `https://app.test/x?month=${month}`;
    const listed = await (await statement.GET(json("GET", undefined, url))).json();
    expect(listed.capabilities).toMatchObject({ reconcile: true, launch: true, contribution: true });
    const byDoc = (doc: string) => listed.lines.find((l: { document: string }) => l.document === doc);
    const [pix, fee, other] = [byDoc("D1"), byDoc("D2"), byDoc("D3")];

    // A saída abre com as contas de despesa; a entrada, com as de receita sem a contribuição mensal e com a grade de contribuições.
    const feeOptions = await (await reconcile.GET(json("GET", undefined, `https://app.test/x?line=${fee.id}`))).json();
    expect(feeOptions.accounts.length).toBeGreaterThan(0);
    expect(feeOptions.accounts.every((a: { nature: string }) => a.nature !== "Receita")).toBe(true);
    expect(feeOptions.capabilities.contribution).toBe(false);
    const pixOptions = await (await reconcile.GET(json("GET", undefined, `https://app.test/x?line=${pix.id}&month=${month}`))).json();
    expect(pixOptions.accounts.map((a: { code: string }) => a.code)).not.toContain("1.01.01");
    expect(pixOptions.contributions.workers.find((w: { worker_id: string }) => w.worker_id === worker)).toMatchObject({ paid_cents: "0", expected_cents: "5000", linked: false });

    // Entrada não vira despesa, e a contribuição mensal não entra como lançamento (contaria duas vezes).
    const asExpense = { account_code: "2.13.01", description: "Pix", cost_center: "Outros", payment_method: "PIX" };
    expect((await reconcile.POST(json("POST", { line_id: other.id, action: "create", entry: asExpense }))).status).toBe(400);
    expect((await reconcile.POST(json("POST", { line_id: other.id, action: "create", entry: { ...asExpense, account_code: "1.01.01" } }))).status).toBe(400);

    // Lança a tarifa direto do extrato: nasce com a data, o valor, o documento e origem Banco, já conciliada.
    const created = await reconcile.POST(json("POST", { line_id: fee.id, action: "create",
      entry: { account_code: "2.12.02", description: "Tarifa Pix Enviado", cost_center: "Institucional / Administração", payment_method: "Débito em Conta" } }));
    expect(created.status).toBe(200);
    const entry = await query(
      `select to_char(e.entry_date,'YYYY-MM-DD') as entry_date, e.amount_cents::text, e.fund_source, e.reference
         from app.treasury_entries e join app.bank_statement_lines l on l.entry_id = e.id where l.id = $1`, [fee.id]
    );
    expect(entry.rows[0]).toEqual({ entry_date: `${month}-03`, amount_cents: "1000", fund_source: "Banco", reference: "D2" });
    // Linha já decidida não é decidida de novo sem desfazer.
    expect((await reconcile.POST(json("POST", { line_id: fee.id, action: "ignore", reason: "Teste" }))).status).toBe(409);

    // O Pix vira a contribuição recebida do trabalhador (sem lançamento), com a data e o documento da linha.
    expect((await reconcile.POST(json("POST", { line_id: pix.id, action: "contribution", worker_id: worker, reference_month: month }))).status).toBe(200);
    const grid = await (await contributions.GET(json("GET", undefined, url))).json();
    expect(grid.rows.find((r: { worker_id: string }) => r.worker_id === worker)).toMatchObject({ paid_cents: "5000", paid_date: `${month}-03`, payment_method: "PIX", reference: "D1" });
    const after = await (await statement.GET(json("GET", undefined, url))).json();
    expect(after.lines.find((l: { id: string }) => l.id === pix.id)).toMatchObject({ status: "matched", linked: { kind: "contribution", month } });
    expect(after.lines.find((l: { id: string }) => l.id === fee.id).linked).toMatchObject({ kind: "entry", account: "2.12.02 — Tarifas de Maquininha / PIX" });
    // A linha de R$ 80 não pega a mesma contribuição (valor diferente)...
    expect((await reconcile.POST(json("POST", { line_id: other.id, action: "contribution", worker_id: worker, reference_month: month }))).status).toBe(400);
    // ...e o valor recebido não muda em Contribuições enquanto a linha estiver conciliada.
    const change = await contributions.POST(json("POST", { reference_month: month, worker_id: worker, expected_cents: 5000, paid_cents: 0 }));
    expect(change.status).toBe(409);
    expect((await change.json()).code).toBe("RECONCILED");

    // Desfazer só solta a linha: a contribuição continua recebida e o lançamento continua existindo.
    expect((await reconcile.POST(json("POST", { line_id: pix.id, action: "undo" }))).status).toBe(200);
    expect((await reconcile.POST(json("POST", { line_id: fee.id, action: "undo" }))).status).toBe(200);
    const paid = await query("select paid_cents::text from app.treasury_contributions where worker_id = $1 and reference_month = $2", [worker, month]);
    expect(paid.rows[0].paid_cents).toBe("5000");
    // Já recebida com o mesmo valor, a contribuição só é vinculada de novo.
    expect((await reconcile.POST(json("POST", { line_id: pix.id, action: "contribution", worker_id: worker, reference_month: month }))).status).toBe(200);
    // O lançamento criado aparece para vincular de novo à tarifa.
    const again = await (await reconcile.GET(json("GET", undefined, `https://app.test/x?line=${fee.id}`))).json();
    expect(again.entries).toHaveLength(1);
    expect((await reconcile.POST(json("POST", { line_id: fee.id, action: "match", entry_id: again.entries[0].id }))).status).toBe(200);

    // Uma despesa de R$ 80 não aparece nem concilia com a entrada de R$ 80.
    const expense = await resource.POST(json("POST", { entry_date: `${month}-04`, account_code: "2.13.01", description: "Compra", amount_cents: 8000,
      cost_center: "Outros", payment_method: "PIX", fund_source: "Banco", reference: "", notes: "" }), { params: Promise.resolve({ resource: "tesouraria-lancamentos" }) });
    const expenseId = (await expense.json()).id;
    const otherOptions = await (await reconcile.GET(json("GET", undefined, `https://app.test/x?line=${other.id}`))).json();
    expect(otherOptions.entries.map((e: { id: string }) => e.id)).not.toContain(expenseId);
    expect((await reconcile.POST(json("POST", { line_id: other.id, action: "match", entry_id: expenseId }))).status).toBe(400);
    const audit = await query("select 1 from app.audit_events where action = 'Conciliação de extrato bancário' and details like $1", [`%contribuição de Katia ${tag}%`]);
    expect(audit.rowCount).toBe(2);
  });

  it("extrato bancário: lança em lote, guarda a regra e o próximo extrato entra conciliado sozinho", async () => {
    const statement = await import("@/app/api/tesouraria/extrato/route");
    const reconcile = await import("@/app/api/tesouraria/conciliacao/route");
    const rulesRoute = await import("@/app/api/tesouraria/regras/route");
    const resource = await import("@/app/api/r/[resource]/route");
    current.actor = await createActor("tesoureiro");
    // Anos 2000 (os outros testes do caixa usam 19xx e 2010s). Três meses seguidos.
    const year = 2000 + Math.floor(Math.random() * 10);
    const first = 1 + Math.floor(Math.random() * 10);
    const [monthA, monthB, monthC] = [0, 1, 2].map((i) => `${year}-${String(first + i).padStart(2, "0")}`);
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const fee = `Tarifa Lote ${tag}`;
    const csv = (month: string, rows: string[][]) => ["Data;Histórico;Valor;Documento",
      ...rows.map(([day, text, value, doc]) => `${day}/${month.slice(5)}/${month.slice(0, 4)};${text};${value};${doc}`)].join("\n");
    const importCsv = async (month: string, rows: string[][]) => {
      const response = await statement.POST(json("POST", { reference_month: month, filename: "extrato.csv", format: "CSV", content: csv(month, rows) }));
      expect(response.status).toBe(201);
      return response.json();
    };
    const linesOf = async (month: string) => (await (await statement.GET(json("GET", undefined, `https://app.test/x?month=${month}`))).json());
    const byDoc = (body: { lines: { document: string }[] }, doc: string) => body.lines.find((l) => l.document === doc) as unknown as
      { id: string; status: string; entry_id: string | null; rule_pattern: string | null; description: string };
    const bankEntry = (date: string, cents: number) => resource.POST(json("POST", { entry_date: date, account_code: "2.12.02", description: `Lançada antes ${tag}`,
      amount_cents: cents, cost_center: "Institucional / Administração", payment_method: "Débito em Conta", fund_source: "Banco", reference: "", notes: "" }),
    { params: Promise.resolve({ resource: "tesouraria-lancamentos" }) });
    const choice = { account_code: "2.12.02", cost_center: "Institucional / Administração", payment_method: "Débito em Conta" };
    const batch = (ids: string[], extra: object = {}) => reconcile.POST(json("POST", { action: "batch", line_ids: ids, entry: choice, ...extra }));

    // Mês A: três tarifas, uma tarifa que já tem lançamento igual (sugestão), uma compra e uma entrada.
    expect((await bankEntry(`${monthA}-05`, 400)).status).toBe(201);
    await importCsv(monthA, [
      ["03", `${fee} Recebido`, "-1,50", `A1${tag}`], ["04", `${fee} Enviado`, "-2,00", `A2${tag}`], ["06", `${fee} Recebido`, "-3,00", `A3${tag}`],
      ["05", `${fee} Enviado`, "-4,00", `A4${tag}`], ["07", `Compra mercado ${tag}`, "-80,00", `A5${tag}`], ["08", `Pix - Recebido FULANO ${tag}`, "100,00", `A6${tag}`]
    ]);
    const a = await linesOf(monthA);
    const [a1, a2, a3, a4, , a6] = [1, 2, 3, 4, 5, 6].map((n) => byDoc(a, `A${n}${tag}`));
    expect(a4.status).toBe("pending");

    // Entrada e saída não vão juntas; saída não vira receita; a linha com lançamento igual vai pela sugestão.
    expect((await batch([a1.id, a6.id])).status).toBe(400);
    expect((await reconcile.POST(json("POST", { action: "batch", line_ids: [a1.id], entry: { ...choice, account_code: "1.04.01" } }))).status).toBe(400);
    expect((await reconcile.POST(json("POST", { action: "batch", line_ids: [a6.id], entry: { ...choice, account_code: "1.01.01" } }))).status).toBe(400);
    const withSuggestion = await batch([a1.id, a4.id]);
    expect(withSuggestion.status).toBe(409);
    expect((await withSuggestion.json()).code).toBe("HAS_SUGGESTION");
    // Regra curta demais não passa (e nada é lançado).
    expect((await batch([a1.id], { rule: { pattern: "Ta" } })).status).toBe(400);

    // O lote: cada linha vira o seu lançamento (data, valor, histórico, documento, origem Banco), conciliado e marcado pela regra.
    const done = await batch([a1.id, a2.id, a3.id], { rule: { pattern: `  ${fee}  ` } });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ launched: 3, total_cents: 650, account: "2.12.02 — Tarifas de Maquininha / PIX", rule: { pattern: fee, matched: 3 } });
    const entries = await query(
      `select to_char(e.entry_date,'YYYY-MM-DD') as entry_date, e.amount_cents::text, e.description, e.fund_source, e.reference, e.payment_method
         from app.bank_statement_lines l join app.treasury_entries e on e.id = l.entry_id where l.id = any($1::uuid[]) order by e.entry_date`, [[a1.id, a2.id, a3.id]]
    );
    expect(entries.rows).toEqual([
      { entry_date: `${monthA}-03`, amount_cents: "150", description: `${fee} Recebido`, fund_source: "Banco", reference: `A1${tag}`, payment_method: "Débito em Conta" },
      { entry_date: `${monthA}-04`, amount_cents: "200", description: `${fee} Enviado`, fund_source: "Banco", reference: `A2${tag}`, payment_method: "Débito em Conta" },
      { entry_date: `${monthA}-06`, amount_cents: "300", description: `${fee} Recebido`, fund_source: "Banco", reference: `A3${tag}`, payment_method: "Débito em Conta" }
    ]);
    expect(byDoc(await linesOf(monthA), `A2${tag}`)).toMatchObject({ status: "matched", rule_pattern: fee });
    // Linha já decidida não entra em outro lote.
    expect((await batch([a1.id])).status).toBe(409);
    const listed = await (await rulesRoute.GET()).json();
    const rule = listed.rules.find((r: { pattern: string }) => r.pattern === fee);
    expect(rule).toMatchObject({ direction: "out", account_code: "2.12.02", uses: 3 });

    // Mês B: ao importar, as tarifas (em maiúsculas também) entram lançadas e conciliadas sozinhas; a que tem lançamento igual
    // fica para a sugestão; uma entrada com o mesmo começo não pega a regra de saída.
    expect((await bankEntry(`${monthB}-09`, 900)).status).toBe(201);
    const imported = await importCsv(monthB, [
      ["02", `${fee} Recebido`, "-1,50", `B1${tag}`], ["03", `${fee.toUpperCase()} ENVIADO`, "-2,50", `B2${tag}`],
      ["09", `${fee} Enviado`, "-9,00", `B3${tag}`], ["10", `${fee} estorno`, "1,50", `B4${tag}`]
    ]);
    expect(imported.ruled).toMatchObject({ applied: 2, skipped: 1, total_cents: 400, reason: "" });
    const b = await linesOf(monthB);
    expect(byDoc(b, `B1${tag}`)).toMatchObject({ status: "matched", rule_pattern: fee });
    expect(byDoc(b, `B2${tag}`)).toMatchObject({ status: "matched", rule_pattern: fee });
    expect(byDoc(b, `B3${tag}`).status).toBe("pending");
    expect(byDoc(b, `B4${tag}`).status).toBe("pending");
    const byRule = await query("select 1 from app.audit_events where action = 'Conciliação de extrato bancário' and details like $1", [`%pela regra “${fee}”%`]);
    expect(byRule.rowCount).toBe(2);

    // Desfazer solta a linha; aplicar de novo não lança outra vez (o lançamento dela continua e vira a sugestão).
    const b1 = byDoc(b, `B1${tag}`);
    expect((await reconcile.POST(json("POST", { line_id: b1.id, action: "undo" }))).status).toBe(200);
    const again = await rulesRoute.POST(json("POST", { action: "apply", month: monthB }));
    expect(await again.json()).toMatchObject({ applied: 0, skipped: 2 });
    expect(byDoc(await linesOf(monthB), `B1${tag}`)).toMatchObject({ status: "pending", rule_pattern: null });

    // Com o caixa do mês fechado, a regra não lança nada.
    await owner((client) => client.query("insert into app.treasury_months (reference_month, status) values ($1, 'Fechado') on conflict (reference_month) do update set status = 'Fechado'", [monthC]));
    const closed = await importCsv(monthC, [["04", `${fee} Recebido`, "-1,50", `C1${tag}`]]);
    expect(closed.ruled).toMatchObject({ applied: 0, reason: "closed" });
    expect(byDoc(await linesOf(monthC), `C1${tag}`).status).toBe("pending");

    // Regra cuja conta foi desativada: a linha fica a conciliar e as outras seguem (o Dedo-duro continua íntegro).
    const extra = `Taxa Extra ${tag}`;
    const saved = await rulesRoute.POST(json("POST", { action: "save", pattern: extra, direction: "out", ...choice, account_code: "2.12.01" }));
    expect(saved.status).toBe(200);
    const extraId = (await saved.json()).id;
    await owner((client) => client.query("update app.financial_accounts set active = false where code = '2.12.01'"));
    try {
      const failed = await importCsv(monthA, [["09", `${extra} mensal`, "-7,00", `A7${tag}`]]);
      expect(failed.ruled).toMatchObject({ applied: 0, skipped: 2 });
      expect(byDoc(await linesOf(monthA), `A7${tag}`)).toMatchObject({ status: "pending", entry_id: null });
    } finally {
      await owner((client) => client.query("update app.financial_accounts set active = true where code = '2.12.01'"));
    }
    expect((await rulesRoute.POST(json("POST", { action: "delete", id: extraId }))).status).toBe(200);

    // Mudar a regra: outra conta; começo curto e contribuição mensal não passam; o mesmo começo não vira regra repetida.
    expect((await rulesRoute.POST(json("POST", { action: "save", id: rule.id, pattern: fee, ...choice, account_code: "2.12.01" }))).status).toBe(200);
    expect((await rulesRoute.POST(json("POST", { action: "save", id: rule.id, pattern: "Tar", ...choice }))).status).toBe(400);
    expect((await rulesRoute.POST(json("POST", { action: "save", pattern: `Pix ${tag}`, direction: "in", ...choice, account_code: "1.01.01" }))).status).toBe(400);
    expect((await rulesRoute.POST(json("POST", { action: "save", pattern: "Pix - Recebido", direction: "in", ...choice, account_code: "1.04.02" }))).status).toBe(400);
    expect((await rulesRoute.POST(json("POST", { action: "save", pattern: fee.toLowerCase(), direction: "out", ...choice }))).status).toBe(200);
    const changed = (await (await rulesRoute.GET()).json()).rules.filter((r: { pattern: string }) => r.pattern.toLowerCase() === fee.toLowerCase());
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ id: rule.id, account_code: "2.12.02" });

    // Apagar a regra: o que ela lançou e conciliou continua, só perde a marca.
    expect((await rulesRoute.POST(json("POST", { action: "delete", id: rule.id }))).status).toBe(200);
    expect(byDoc(await linesOf(monthA), `A1${tag}`)).toMatchObject({ status: "matched", rule_pattern: null, entry_id: expect.any(String) });
    const audit = await query<{ action: string }>("select action from app.audit_events where entity_type = 'tesouraria-extrato-regra' and entity_id = $1 order by sequence", [rule.id]);
    expect(audit.rows.map((r) => r.action)).toEqual(
      ["Regra do extrato criada", "Regra do extrato alterada", "Regra do extrato alterada", "Regra do extrato apagada"]
    );
  });

  it("extrato bancário: link sem senha para classificar — o administrativo escolhe a conta e a Tesouraria confere e lança", async () => {
    const statement = await import("@/app/api/tesouraria/extrato/route");
    const reconcile = await import("@/app/api/tesouraria/conciliacao/route");
    const linkRoute = await import("@/app/api/tesouraria/extrato-link/route");
    const share = await import("@/lib/treasury-share");
    current.actor = await createActor("tesoureiro");
    // Anos 1980–1999 (os outros testes do caixa usam 1920–1979, 2000s e 2010s).
    const month = `19${80 + Math.floor(Math.random() * 20)}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}`;
    const [y, m] = [month.slice(0, 4), month.slice(5)];
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const csv = ["Data;Histórico;Valor;Documento",
      `03/${m}/${y};Pix - Enviado CEMIG ${tag};-150,00;S1${tag}`,
      `04/${m}/${y};Pix - Recebido DOADOR ${tag};200,00;S2${tag}`,
      `05/${m}/${y};Pix - Recebido KATIA ${tag};50,00;S3${tag}`,
      `06/${m}/${y};Pix - Enviado OFICINA ${tag};-300,00;S4${tag}`].join("\n");
    expect((await statement.POST(json("POST", { reference_month: month, filename: "extrato.csv", format: "CSV", content: csv }))).status).toBe(201);

    // A Tesouraria gera o link: o endereço leva o token, que só aparece agora; não há senha.
    const created = await linkRoute.POST(json("POST", { action: "create", month, recipient: "Administrativo" }));
    expect(created.status).toBe(200);
    const createdBody = await created.json();
    const { url, id } = createdBody;
    expect(url).toMatch(/^https:\/\/app\.example\.test\/classificar\/[A-Za-z0-9_-]{32}$/);
    expect(createdBody).not.toHaveProperty("pin");
    const token = url.split("/classificar/")[1];
    expect(await share.sharePreview(token)).toEqual({ month, recipient: "Administrativo" });
    expect(await share.sharePreview("x".repeat(32))).toBeNull();

    // Quem tem o link entra direto; um token que não existe não abre.
    await expect(share.openShare("x".repeat(32))).rejects.toMatchObject({ status: 404 });
    const opened = await share.openShare(token);
    const data = await share.sharedLines(opened);
    const ours = data.lines.filter((l: { document: string }) => l.document.endsWith(tag));
    expect(ours).toHaveLength(4);
    expect(data.accounts.map((a: { code: string }) => a.code)).not.toContain("1.01.01");
    const linkLine = (doc: string) => ours.find((l: { document: string }) => l.document === `${doc}${tag}`) as { id: string };

    // Lado errado, mensalidade numa saída e a conta da contribuição mensal são recusados.
    await expect(share.classifyLine(opened, { line_id: linkLine("S1").id, kind: "account", account_code: "1.04.02" })).rejects.toMatchObject({ status: 400 });
    await expect(share.classifyLine(opened, { line_id: linkLine("S1").id, kind: "contribution" })).rejects.toMatchObject({ status: 400 });
    await expect(share.classifyLine(opened, { line_id: linkLine("S2").id, kind: "account", account_code: "1.01.01" })).rejects.toMatchObject({ status: 400 });
    await share.classifyLine(opened, { line_id: linkLine("S1").id, kind: "account", account_code: "2.13.01", note: "conta de luz" });
    await share.classifyLine(opened, { line_id: linkLine("S2").id, kind: "account", account_code: "1.04.02", note: "doação" });
    await share.classifyLine(opened, { line_id: linkLine("S3").id, kind: "contribution", note: "mensalidade da Kátia" });
    await share.classifyLine(opened, { line_id: linkLine("S4").id, kind: "", note: "não sei" });

    // A Tesouraria vê a classificação; só as que têm conta são lançadas, com o centro de custo escolhido para cada conta.
    const listed = await (await statement.GET(json("GET", undefined, `https://app.test/x?month=${month}`))).json();
    const line = (doc: string) => listed.lines.find((l: { document: string }) => l.document === `${doc}${tag}`);
    expect(line("S1")).toMatchObject({ status: "pending", class_kind: "account", class_account_code: "2.13.01", class_note: "conta de luz", classified_name: "Administrativo" });
    expect(line("S3")).toMatchObject({ class_kind: "contribution", class_account_code: null, class_note: "mensalidade da Kátia" });
    expect(line("S4")).toMatchObject({ class_kind: null, class_note: "não sei" });
    expect(listed.shares.find((s: { id: string }) => s.id === id)).toMatchObject({ active: true, classified: 4, recipient: "Administrativo" });
    const centers = { "2.13.01": "Institucional / Administração", "1.04.02": "Outros" };
    expect((await reconcile.POST(json("POST", { action: "classified", line_ids: [line("S1").id, line("S3").id], centers }))).status).toBe(400);
    expect((await reconcile.POST(json("POST", { action: "classified", line_ids: [line("S1").id], centers: {} }))).status).toBe(400);
    const launched = await reconcile.POST(json("POST", { action: "classified", line_ids: [line("S1").id, line("S2").id], centers }));
    expect(launched.status).toBe(200);
    expect(await launched.json()).toMatchObject({ launched: 2, total_cents: 35000 });
    const entries = await query(
      `select e.account_code, e.description, e.cost_center, e.payment_method, e.fund_source, e.amount_cents::text, e.notes
         from app.bank_statement_lines l join app.treasury_entries e on e.id = l.entry_id where l.id = any($1::uuid[]) order by e.entry_date`,
      [[line("S1").id, line("S2").id]]
    );
    expect(entries.rows[0]).toMatchObject({
      account_code: "2.13.01", description: `conta de luz — Pix - Enviado CEMIG ${tag}`, cost_center: "Institucional / Administração",
      payment_method: "PIX", fund_source: "Banco", amount_cents: "15000"
    });
    expect(entries.rows[0].notes).toContain("Classificado por Administrativo");
    expect(entries.rows[1]).toMatchObject({ account_code: "1.04.02", cost_center: "Outros", amount_cents: "20000" });

    // Pelo link, a linha lançada some e não pode mais ser mudada.
    const after = await share.sharedLines(opened);
    expect(after.lines.filter((l: { document: string }) => l.document.endsWith(tag)).map((l: { document: string }) => l.document).sort()).toEqual([`S3${tag}`, `S4${tag}`]);
    await expect(share.classifyLine(opened, { line_id: line("S1").id, kind: "", note: "" })).rejects.toMatchObject({ status: 409 });

    // Cancelado, o link para de abrir na hora e não classifica mais nada.
    expect((await linkRoute.POST(json("POST", { action: "revoke", id }))).status).toBe(200);
    await expect(share.openShare(token)).rejects.toMatchObject({ status: 404 });
    expect(await share.sharePreview(token)).toBeNull();

    // Outro link do mesmo mês abre sozinho, com o seu próprio token.
    const second = await (await linkRoute.POST(json("POST", { action: "create", month, recipient: "Teste" }))).json();
    const token2 = second.url.split("/classificar/")[1];
    expect(token2).not.toBe(token);
    expect((await share.openShare(token2)).recipient).toBe("Teste");

    const linkAudit = await query<{ action: string }>(
      "select action from app.audit_events where entity_type = 'tesouraria-extrato-link' and entity_id = any($1::text[]) order by sequence", [[id, second.id]]
    );
    expect(linkAudit.rows.map((r) => r.action)).toEqual([
      "Link de classificação do extrato criado", "Link de classificação do extrato cancelado", "Link de classificação do extrato criado"
    ]);
    const classified = await query("select 1 from app.audit_events where action = 'Linha do extrato classificada pelo link' and details like $1", [`%${tag}%`]);
    expect(classified.rowCount).toBe(4);
  });

  it("extrato bancário: mensalidade pelo link com o trabalhador e o mês — ao lançar, o recebimento entra na contribuição dele", async () => {
    const statement = await import("@/app/api/tesouraria/extrato/route");
    const reconcile = await import("@/app/api/tesouraria/conciliacao/route");
    const linkRoute = await import("@/app/api/tesouraria/extrato-link/route");
    const share = await import("@/lib/treasury-share");
    current.actor = await createActor("tesoureiro");
    // Anos 1980–1999, de fevereiro em diante (o mês anterior fica no mesmo ano).
    const month = `19${80 + Math.floor(Math.random() * 20)}-${String(2 + Math.floor(Math.random() * 11)).padStart(2, "0")}`;
    const [y, m] = [month.slice(0, 4), month.slice(5)];
    const prev = `${y}-${String(Number(m) - 1).padStart(2, "0")}`;
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const worker = (await query<{ id: string }>(
      "insert into app.workers (full_name, status, contribution_cents) values ($1,'active',5000) returning id", [`Katia ${tag} Mensal`]
    )).rows[0].id;
    const inactive = (await query<{ id: string }>("insert into app.workers (full_name, status) values ($1,'inactive') returning id", [`Fora ${tag}`])).rows[0].id;
    const csv = ["Data;Histórico;Valor;Documento",
      `05/${m}/${y};Pix - Recebido KATIA ${tag};47,00;M1${tag}`,
      `06/${m}/${y};Pix - Recebido ALGUEM ${tag};47,00;M2${tag}`,
      `07/${m}/${y};Pix - Recebido KATIA ${tag};47,00;M3${tag}`].join("\n");
    expect((await statement.POST(json("POST", { reference_month: month, filename: "extrato.csv", format: "CSV", content: csv }))).status).toBe(201);
    const { url } = await (await linkRoute.POST(json("POST", { action: "create", month, recipient: "Administrativo" }))).json();
    const opened = await share.openShare(url.split("/classificar/")[1]);
    const data = await share.sharedLines(opened);
    // Pelo link vai só o nome de quem está ativo (sem valor combinado nem o que pagou).
    const listedWorker = data.workers.find((w: { id: string }) => w.id === worker);
    expect(listedWorker).toEqual({ id: worker, full_name: `Katia ${tag} Mensal` });
    expect(data.workers.some((w: { id: string }) => w.id === inactive)).toBe(false);
    const ours = (doc: string) => (data.lines.find((l: { document: string }) => l.document === `${doc}${tag}`) as { id: string }).id;

    // Trabalhador fora dos ativos é recusado; sem mês, vale o mês da linha; trocar para conta apaga o trabalhador.
    await expect(share.classifyLine(opened, { line_id: ours("M1"), kind: "contribution", worker_id: inactive })).rejects.toMatchObject({ status: 404 });
    expect(await share.classifyLine(opened, { line_id: ours("M1"), kind: "contribution", worker_id: worker, note: "mensalidade" }))
      .toMatchObject({ class_kind: "contribution", class_worker_id: worker, class_month: month });
    await share.classifyLine(opened, { line_id: ours("M2"), kind: "contribution", worker_id: worker });
    expect(await share.classifyLine(opened, { line_id: ours("M2"), kind: "account", account_code: "1.04.02", worker_id: worker }))
      .toMatchObject({ class_kind: "account", class_worker_id: null, class_month: null });
    await share.classifyLine(opened, { line_id: ours("M2"), kind: "contribution" });
    await share.classifyLine(opened, { line_id: ours("M3"), kind: "contribution", worker_id: worker, month: prev });

    const listed = await (await statement.GET(json("GET", undefined, `https://app.test/x?month=${month}`))).json();
    const line = (doc: string) => listed.lines.find((l: { document: string }) => l.document === `${doc}${tag}`);
    expect(line("M1")).toMatchObject({ class_kind: "contribution", class_worker_id: worker, class_worker_name: `Katia ${tag} Mensal`, class_month: month });
    expect(line("M2")).toMatchObject({ class_kind: "contribution", class_worker_id: null, class_month: null });
    expect(line("M3")).toMatchObject({ class_worker_id: worker, class_month: prev });

    // Mensalidade sem o trabalhador não lança — e, tudo ou nada, a outra também não entra.
    expect((await reconcile.POST(json("POST", { action: "classified", line_ids: [line("M1").id, line("M2").id] }))).status).toBe(400);
    const contributions = () => query<{ reference_month: string; expected_cents: string; paid_cents: string; paid_date: string; payment_method: string; id: string }>(
      `select id, reference_month, expected_cents::text, paid_cents::text, to_char(paid_date,'YYYY-MM-DD') as paid_date, payment_method
         from app.treasury_contributions where worker_id = $1 order by reference_month`, [worker]
    );
    expect((await contributions()).rowCount).toBe(0);

    // Com o trabalhador: o recebimento entra na contribuição dele, no mês escolhido, e a linha fica conciliada com ela.
    const launched = await reconcile.POST(json("POST", { action: "classified", line_ids: [line("M1").id, line("M3").id] }));
    expect(launched.status).toBe(200);
    expect(await launched.json()).toMatchObject({ launched: 2, contributions: 2, total_cents: 9400 });
    const rows = (await contributions()).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ reference_month: prev, expected_cents: "5000", paid_cents: "4700", paid_date: `${y}-${m}-07`, payment_method: "PIX" });
    expect(rows[1]).toMatchObject({ reference_month: month, expected_cents: "5000", paid_cents: "4700", paid_date: `${y}-${m}-05`, payment_method: "PIX" });
    const decided = await query<{ document: string; status: string; entry_id: string | null; contribution_id: string | null }>(
      "select document, status, entry_id, contribution_id from app.bank_statement_lines where id = any($1::uuid[]) order by document", [[line("M1").id, line("M3").id]]
    );
    expect(decided.rows).toEqual([
      { document: `M1${tag}`, status: "matched", entry_id: null, contribution_id: rows[1].id },
      { document: `M3${tag}`, status: "matched", entry_id: null, contribution_id: rows[0].id }
    ]);
    const audit = await query<{ details: string }>(
      "select details from app.audit_events where action = 'Conciliação de extrato bancário' and entity_id = $1", [line("M1").id]
    );
    expect(audit.rows[0].details).toContain(`pela classificação de Administrativo · com contribuição de Katia ${tag} Mensal`);

    // Lançada, a linha não pode ser lançada de novo.
    expect((await reconcile.POST(json("POST", { action: "classified", line_ids: [line("M1").id] }))).status).toBe(409);

    // Ficha excluída antes de lançar: a linha só perde o trabalhador (e a exclusão não trava).
    const gone = (await query<{ id: string }>("insert into app.workers (full_name, status) values ($1,'active') returning id", [`Sai ${tag}`])).rows[0].id;
    await share.classifyLine(opened, { line_id: ours("M2"), kind: "contribution", worker_id: gone });
    await query("select app.delete_worker_ficha($1)", [gone]);
    expect((await query("select class_kind, class_worker_id from app.bank_statement_lines where id = $1", [ours("M2")])).rows[0])
      .toEqual({ class_kind: "contribution", class_worker_id: null });
  });

  it("whatsapp: só entra na fila com consentimento e o envio é registrado", async () => {
    const queue = await import("@/app/api/whatsapp/route");
    const item = await import("@/app/api/whatsapp/[id]/route");
    current.actor = await createActor("tesoureiro");
    const message = { scope: "tesouraria", recipient_name: "Maria Teste", phone: "(31) 99999-1234", body: "Bom dia! Seguem os dados da contribuição.", consent_source: "Autorização na ficha" };
    expect((await queue.POST(json("POST", { ...message, consent: false }))).status).toBe(400);
    const created = await queue.POST(json("POST", { ...message, consent: true }));
    expect(created.status).toBe(201);
    const { id, phone } = await created.json();
    expect(phone).toBe("5531999991234");
    expect((await item.POST(json("POST", { scope: "tesouraria", action: "sent" }), { params: Promise.resolve({ id }) })).status).toBe(200);
    // Fora da fila, não se decide de novo.
    expect((await item.POST(json("POST", { scope: "tesouraria", action: "cancel", reason: "Enganei-me" }), { params: Promise.resolve({ id }) })).status).toBe(409);
    const audit = await query("select 1 from app.audit_events where entity_type = 'whatsapp' and entity_id = $1 and action like '%enviada%'", [id]);
    expect(audit.rowCount).toBe(1);
  });
  it("livraria: disponível e painel descontam empréstimos menos devoluções", async () => {
    const { availableCopies, bookshopSummary } = await import("@/lib/bookshop");
    const book = await owner(async (client) => {
      const b = await client.query<{ id: string }>("insert into app.books (code, title, purpose, active) values ($1, 'Obra de teste', 'Empréstimos', 'Ativo') returning id", [`T-${randomUUID().slice(0, 6)}`]);
      await client.query("insert into app.book_stock_moves (book_id, direction, quantity, move_date) values ($1, 'Entrada', 5, current_date)", [b.rows[0].id]);
      const loan = await client.query<{ id: string }>("insert into app.book_loans (book_id, borrower, quantity, loan_date, due_date) values ($1, 'Leitor', 3, current_date, current_date + 7) returning id", [b.rows[0].id]);
      await client.query("insert into app.book_loan_returns (loan_id, quantity, return_date) values ($1, 1, current_date)", [loan.rows[0].id]);
      return b.rows[0].id;
    });
    expect(await transaction((client) => availableCopies(client, book))).toBe(3);
    const summary = await bookshopSummary();
    expect(JSON.stringify(summary)).toContain("Obra de teste");
  });

  it("as tabelas dos cadastros batem com as definições do motor", async () => {
    const { RESOURCE_LIST } = await import("@/lib/resources/registry");
    const columns = await query<{ table_name: string; column_name: string }>(
      "select table_name, column_name from information_schema.columns where table_schema = 'app'"
    );
    const byTable = new Map<string, Set<string>>();
    for (const row of columns.rows) {
      if (!byTable.has(row.table_name)) byTable.set(row.table_name, new Set());
      byTable.get(row.table_name)!.add(row.column_name);
    }
    const missing: string[] = [];
    for (const def of RESOURCE_LIST) {
      const table = byTable.get(def.table);
      if (!table) { missing.push(`${def.key}: tabela app.${def.table} não existe`); continue; }
      for (const field of def.fields) if (!table.has(field.name)) missing.push(`${def.key}: coluna ${field.name}`);
      for (const column of ["id", "archived_at", "archive_reason", "version", "created_at", "created_by", "updated_at", "updated_by"]) {
        if (!table.has(column)) missing.push(`${def.key}: coluna padrão ${column}`);
      }
      for (const column of Object.keys(def.fixed ?? {})) if (!table.has(column)) missing.push(`${def.key}: coluna fixa ${column}`);
    }
    expect(missing).toEqual([]);
  });
  it("cadastro online: envio público cai na fila, Administrador aplica e o expurgo remove os antigos", async () => {
    const publicRoute = await import("@/app/api/public/worker-submissions/route");
    const list = await import("@/app/api/workers/submissions/route");
    const review = await import("@/app/api/workers/submissions/[id]/route");
    const ip = `198.51.100.${Math.floor(Math.random() * 250)}`;
    const send = (body: object) => publicRoute.POST(new Request("https://app.test/api/public/worker-submissions", {
      method: "POST", headers: { "Content-Type": "application/json", "x-real-ip": ip, "user-agent": "vitest" }, body: JSON.stringify(body)
    }));
    const name = `Cadastro Online ${randomUUID().slice(0, 8)}`;
    const cpfBase = randomUUID().replace(/\D/g, "").padEnd(9, "7").slice(0, 9);
    const cpfDigit = (length: number, source: string) => {
      let sum = 0;
      for (let index = 0; index < length; index += 1) sum += Number(source[index]) * (length + 1 - index);
      const mod = (sum * 10) % 11;
      return mod === 10 ? 0 : mod;
    };
    const cpfFirst = cpfDigit(9, cpfBase);
    const form = {
      full_name: name, cpf: `${cpfBase}${cpfFirst}${cpfDigit(10, cpfBase + cpfFirst)}`,
      phone: "(51) 99876-5432", birth_date: "1980-03-15", departments: ["doutrina"], functions: ["Passista"],
      available_days: [3], accepts_volunteer_law: true, privacy_acknowledged: true, contribution_cents: 99999, contribution_due_day: 10
    };

    // A flag nasce desligada: formulário fechado.
    await owner((client) => client.query("update app.feature_flags set enabled = false where key = 'public_worker_form'"));
    expect((await send(form)).status).toBe(404);
    await owner((client) => client.query("update app.feature_flags set enabled = true where key = 'public_worker_form'"));

    const before = await query<{ count: number }>("select count(*)::int as count from app.workers");
    expect((await send(form)).status).toBe(201);
    expect((await send({ ...form, departments: ["doutrina", "infancia"] })).status).toBe(201);
    expect((await query<{ count: number }>("select count(*)::int as count from app.workers")).rows[0].count).toBe(before.rows[0].count);

    current.actor = coordinator;
    expect((await list.GET()).status).toBe(403);
    current.actor = admin;
    const queue = (await (await list.GET()).json()).submissions.filter((s: { payload: { full_name: string } }) => s.payload.full_name === name);
    expect(queue).toHaveLength(2);
    expect(queue[0].payload).toMatchObject({ contribution_cents: 99999, contribution_due_day: 10 });

    const post = (id: string, body: object) => review.POST(json("POST", body), { params: Promise.resolve({ id }) });
    const created = await (await post(queue[0].id, { action: "create" })).json();
    expect(created).toMatchObject({ result: "created", status: "pending" });
    // Simula a aprovação da Diretoria para conferir a volta para pendente.
    await owner((client) => client.query("update app.workers set status = 'active' where id = $1", [created.worker_id]));

    // O segundo envio agora encontra a ficha criada e, ao mudar departamentos, devolve para a Diretoria.
    const again = (await (await list.GET()).json()).submissions.find((s: { id: string }) => s.id === queue[1].id);
    expect(again.suggestions[0]).toMatchObject({ worker_id: created.worker_id });
    const applied = await (await post(queue[1].id, { action: "apply", worker_id: created.worker_id, version: 1 })).json();
    expect(applied).toMatchObject({ result: "updated", status: "pending", resubmitted: true });
    const row = await query<{ status: string; version: number; departments: string[] }>(
      `select w.status, w.version, array(select department_key from app.worker_departments where worker_id = w.id order by 1) as departments
         from app.workers w where w.id = $1`,
      [created.worker_id]
    );
    expect(row.rows[0]).toEqual({ status: "pending", version: 2, departments: ["doutrina", "infancia"] });
    expect((await post(queue[1].id, { action: "discard", note: "repetido" })).status).toBe(409);

    // Limite por IP: os dois envios acima contam; o sexto da mesma conexão é recusado.
    for (let i = 0; i < 3; i += 1) expect((await send(form)).status).toBe(201);
    expect((await send(form)).status).toBe(429);

    // Expurgo: só envios já tratados e antigos.
    await owner((client) => client.query("update app.worker_submissions set reviewed_at = now() - interval '91 days' where id = $1", [queue[0].id]));
    const purged = await query(
      "delete from app.worker_submissions where status in ('applied','discarded') and reviewed_at < now() - make_interval(days => $1)",
      [90]
    );
    expect(purged.rowCount).toBe(1);
  });

  it("consulta de trabalhadores respeita o escopo de leitura", async () => {
    const lookup = await import("@/app/api/lookup/workers/route");
    const [doutrinaWorker, infanciaWorker] = await owner(async (client) => {
      const created: string[] = [];
      for (const department of ["doutrina", "infancia"]) {
        const inserted = await client.query<{ id: string }>(
          "insert into app.workers (full_name, status) values ($1,'active') returning id",
          [`Escopo ${department} ${randomUUID().slice(0, 6)}`]
        );
        await client.query("insert into app.worker_departments (worker_id, department_key) values ($1,$2)", [inserted.rows[0].id, department]);
        created.push(inserted.rows[0].id);
      }
      return created;
    });

    // Coordenador só da Doutrina não enxerga a ficha da Infância.
    current.actor = await createActor("coordenador", ["doutrina"]);
    const scoped = await (await lookup.GET(json("GET", undefined, "https://app.test/api/lookup/workers"))).json();
    const scopedIds = scoped.workers.map((w: { id: string }) => w.id);
    expect(scopedIds).toContain(doutrinaWorker);
    expect(scopedIds).not.toContain(infanciaWorker);
    // Nem espiando outro departamento pela consulta.
    expect((await lookup.GET(json("GET", undefined, "https://app.test/api/lookup/workers?department=infancia"))).status).toBe(403);

    // Quem organiza a limpeza precisa da Casa inteira.
    current.actor = await createActor("coordenador", ["patrimonio"]);
    const houseWide = await (await lookup.GET(json("GET", undefined, "https://app.test/api/lookup/workers"))).json();
    const houseIds = houseWide.workers.map((w: { id: string }) => w.id);
    expect(houseIds).toContain(doutrinaWorker);
    expect(houseIds).toContain(infanciaWorker);
  });
  it("nome na escala: automático igual ao da ficha, sem repetir, e o digitado é respeitado", async () => {
    const { defaultScaleName } = await import("@/lib/person-name");
    // Mesmos casos de lib/person-name.test.ts: a regra do banco (que grava) e a da ficha (que mostra) batem.
    const names = [
      "Adalberto Flandes Luciano", "Maria de Jesus", "Ana Maria da Silva", "João Paulo dos Santos Filho",
      "Carlos Alberto Souza Júnior", "João Silva Filho", "Pedro II de Alcântara", "Ana Claudia M Silva",
      "Washington Barbosa", "Cleide", "  Lucivânia   de Sena Ferreira dos Santos "
    ];
    for (const name of names) {
      const row = await query<{ scale: string }>("select app.scale_name_default($1) as scale", [name]);
      expect(row.rows[0].scale).toBe(defaultScaleName(name));
    }

    const tag = randomUUID().slice(0, 6);
    const insert = async (fullName: string, scaleName: string | null) => (await query<{ id: string; scale_name: string }>(
      "insert into app.workers (full_name, status, scale_name) values ($1,'active',$2) returning id, scale_name", [fullName, scaleName]
    )).rows[0];
    const first = await insert(`Zeca${tag} Meio Fim${tag}`, null);
    expect(first.scale_name).toBe(`Zeca${tag} Fim${tag}`);
    // Mesmo nome automático de outro trabalhador: fica o nome completo (também quando a ficha manda o automático).
    const second = await insert(`Zeca${tag} Outro Fim${tag}`, `Zeca${tag} Fim${tag}`);
    expect(second.scale_name).toBe(`Zeca${tag} Outro Fim${tag}`);
    const typed = await insert(`Roberto${tag} Carlos Lima`, "  Beto   da Doutrina ");
    expect(typed.scale_name).toBe("Beto da Doutrina");

    // Em branco volta ao automático; mudar só a situação não mexe no nome.
    const cleared = await query<{ scale_name: string }>("update app.workers set scale_name = '' where id = $1 returning scale_name", [typed.id]);
    expect(cleared.rows[0].scale_name).toBe(`Roberto${tag} Lima`);
    await query("update app.workers set scale_name = 'Robertinho' where id = $1", [typed.id]);
    const status = await query<{ scale_name: string }>("update app.workers set status = 'inactive' where id = $1 returning scale_name", [typed.id]);
    expect(status.rows[0].scale_name).toBe("Robertinho");
    // Corrigir o nome completo com o nome na escala digitado: o digitado continua.
    const renamed = await query<{ scale_name: string }>("update app.workers set full_name = $2, scale_name = scale_name where id = $1 returning scale_name", [typed.id, `Roberto${tag} Carlos Lima Neto`]);
    expect(renamed.rows[0].scale_name).toBe("Robertinho");
  });

  it("nome na escala direto na lista: só o Administrador grava, com versão e Dedo-duro", async () => {
    const route = await import("@/app/api/workers/[id]/nome-escala/route");
    const tag = randomUUID().slice(0, 6);
    const created = (await query<{ id: string; version: number }>(
      "insert into app.workers (full_name, status) values ($1,'active') returning id, version", [`Lista${tag} Meio Final${tag}`]
    )).rows[0];
    const call = (body: object) => route.PATCH(json("PATCH", body), { params: Promise.resolve({ id: created.id }) });

    current.actor = coordinator;
    expect((await call({ scale_name: "Outro", version: created.version })).status).toBe(403);

    current.actor = admin;
    const saved = await call({ scale_name: "  Irmã   Lista ", version: created.version });
    expect(saved.status).toBe(200);
    const body = await saved.json();
    expect(body).toMatchObject({ scale_name: "Irmã Lista", version: created.version + 1 });
    // Versão antiga: recusa em vez de sobrescrever.
    expect((await call({ scale_name: "Velha", version: created.version })).status).toBe(409);
    // Em branco volta ao automático.
    const cleared = await (await call({ scale_name: "", version: body.version })).json();
    expect(cleared.scale_name).toBe(`Lista${tag} Final${tag}`);
    const audit = await query<{ after_json: { scale_name: string } }>(
      "select after_json from app.audit_events where action = 'Nome na escala alterado' and entity_id = $1 order by sequence desc limit 1", [created.id]
    );
    expect(audit.rows[0].after_json.scale_name).toBe(`Lista${tag} Final${tag}`);
  });
});
