import { beforeEach, describe, expect, it, vi } from "vitest";
import { attendanceStats, isValidAttendanceCell } from "@/lib/doutrina-attendance";
import {
  FREE_THEME, TEMPLATES, THEME_MAX, authorizedWeeks, buildScale, medSheetBlocks, pairedMeetingLabel, themeLabel, typedThemeText, typedThemeValue, canAddExtra, findConflicts, fixedKey, isWeeklyMed, monthDays, monthWeekRange, parseFixedKey, parseSlotKey, medWeekMessage,
  roleOf, rowOrder, slotAvailability, slotKey, studySequence, supersededFixed, validateFixed, validateSlotChoice, validateSlotValue, weekStart, type ScaleWorker
} from "@/lib/doutrina-scale";

const ALL = ["Passista", "Psicofônico", "Dialogador", "Dirigente de Reunião", "Dirigente de Estudo", "Expositor de Estudo", "Palestrante", "Dirigente de Palestra", "Entrevistador", "Recepcionista"];
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const team = (size: number, functions = ALL, days = [0, 1, 3, 4, 5, 6]): ScaleWorker[] =>
  Array.from({ length: size }, (_, i) => ({ id: uuid(i + 1), name: `Trabalhador ${String(i + 1).padStart(2, "0")}`, functions, days }));
const speakers = [{ id: uuid(900), name: "Externo A" }, { id: uuid(901), name: "Externo B" }];
const studies = [
  { id: uuid(800), type: "ESE", code: "ROT. 14", title: "Bem-aventurados os aflitos" },
  { id: uuid(801), type: "PALESTRA", code: "", title: "Perdão" },
  { id: uuid(802), type: "MEP", code: "R1", title: "Roteiro 1" }
];

describe("sequência de roteiros", () => {
  const rot = (n: number, code = `ROT. ${String(n).padStart(3, "0")}`) => ({ id: uuid(700 + n), type: "ESE", code, title: `Roteiro ${n}` });
  const ese = [rot(72), rot(70), rot(71), rot(74), rot(71, "ROT. 71"), { id: uuid(799), type: "ESE", code: "", title: "Sem número" }, { ...rot(73), type: "MEP" }];

  it("escolhido o 70, os próximos dias recebem 71, 72, 74 (pula números que faltam e repetidos)", () => {
    expect(studySequence(ese, uuid(770), 3).map((s) => s.code)).toEqual(["ROT. 071", "ROT. 072", "ROT. 074"]);
    expect(studySequence(ese, uuid(770), 1).map((s) => s.code)).toEqual(["ROT. 071"]);
  });

  it("no último número, sem número ou em tema de palestra não preenche nada", () => {
    expect(studySequence(ese, uuid(774), 3)).toEqual([]);
    expect(studySequence(ese, uuid(799), 3)).toEqual([]);
    expect(studySequence([{ id: uuid(1), type: "PALESTRA", code: "1", title: "a" }, { id: uuid(2), type: "PALESTRA", code: "2", title: "b" }], uuid(1), 3)).toEqual([]);
  });
});

describe("calendário", () => {
  it("lista os dias do mês por dia da semana", () => {
    expect(monthDays("2026-09", 3)).toEqual([2, 9, 16, 23, 30]);
    expect(monthDays("2026-02", 0)).toEqual([1, 8, 15, 22]);
  });

  it("valida chaves de posição", () => {
    expect(parseSlotKey("3|6|2|2|3")).toEqual({ dow: 3, si: 6, ri: 2, day: 2, pos: 3 });
    expect(parseSlotKey("2|0|0|1|0")).toBeNull();
    expect(parseSlotKey("3|99|0|1|0")).toBeNull();
    expect(parseSlotKey("3|0|0|1")).toBeNull();
  });
});

describe("geração da escala", () => {
  it("preenche todas as posições com equipe suficiente e sem conflitos", () => {
    const scale = buildScale("2026-09", team(40), speakers, studies);
    // Só ficam vazias as posições de estudo sem roteiro cadastrado (ESDE e Obra neste cenário).
    const empty = [...scale].filter(([key, value]) => !value && roleOf(parseSlotKey(key)!).type !== "STUDY");
    expect(empty).toEqual([]);
    expect(findConflicts(scale)).toEqual([]);
    expect(scale.get(slotKey({ dow: 3, si: 6, ri: 2, day: 2, pos: 3 }))).toMatch(/^w:/);
  });

  it("só usa quem tem a função e o dia disponível", () => {
    const onlyPassistas = team(10, ["Passista"], [5]);
    const scale = buildScale("2026-09", onlyPassistas, [], []);
    for (const [key, value] of scale) {
      const slot = parseSlotKey(key)!;
      const { type } = roleOf(slot);
      if (value) {
        expect(type).toBe("Passista");
        expect(slot.dow).toBe(5);
      }
    }
  });

  it("respeita a folga quarta/sexta do psicofônico", () => {
    const scale = buildScale("2026-09", team(6, ["Psicofônico"]), [], []);
    const med = (dow: number) => [...scale].filter(([k, v]) => v && parseSlotKey(k)!.dow === dow && roleOf(parseSlotKey(k)!).type === "Psicofônico");
    for (const [wk, wv] of med(3)) {
      const day = parseSlotKey(wk)!.day;
      expect(med(5).filter(([fk, fv]) => fv === wv && parseSlotKey(fk)!.day === day + 2)).toEqual([]);
    }
  });

  it("alterna palestrante externo e interno", () => {
    const scale = buildScale("2026-09", team(3, ["Palestrante"]), speakers, studies);
    const values = [...scale].filter(([key]) => roleOf(parseSlotKey(key)!).type === "SPEAKER").map(([, value]) => value[0]);
    expect(values).toContain("s");
    expect(values).toContain("w");
  });

  it("usa só estudos do tipo da atividade", () => {
    const scale = buildScale("2026-09", [], [], studies);
    for (const [key, value] of scale) {
      const { type, section } = roleOf(parseSlotKey(key)!);
      if (type !== "STUDY" || !value) continue;
      expect(studies.find((s) => `t:${s.id}` === value)?.type).toBe(section.s);
    }
  });

  it("é determinística", () => {
    expect([...buildScale("2026-10", team(15), speakers, studies)]).toEqual([...buildScale("2026-10", team(15), speakers, studies)]);
  });
});

describe("conferência e edição manual", () => {
  const workers = team(5);
  const w1 = `w:${workers[0].id}`;

  it("aponta duplicidade no mesmo dia", () => {
    const assignments = new Map([["3|0|0|2|0", w1], ["3|1|0|2|0", w1], ["3|0|0|9|0", w1]]);
    const conflicts = findConflicts(assignments);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ type: "same_day", workerId: workers[0].id });
  });

  it("psicofônico na quarta e na sexta da mesma semana é pendência (RN-ESC-001)", () => {
    const assignments = new Map([["3|7|2|2|0", w1], ["5|3|2|4|0", w1]]);
    expect(findConflicts(assignments, "2026-09")).toEqual([{ id: `med:${workers[0].id}|2026-08-31`, type: "med_week", workerId: workers[0].id, keys: ["3|7|2|2|0", "5|3|2|4|0"] }]);
    // Semanas diferentes (quarta 02/09 e sexta 11/09) não são pendência.
    expect(findConflicts(new Map([["3|7|2|2|0", w1], ["5|3|2|11|0", w1]]), "2026-09")).toEqual([]);
  });

  it("recusa a escolha manual de psicofônico na outra reunião da semana e de duas funções na mesma data", () => {
    const context = { assignments: new Map([["3|7|2|2|0", w1]]), workers, speakers, studies };
    expect(validateSlotChoice("2026-09", parseSlotKey("5|3|2|4|0")!, w1, context)).toBe(medWeekMessage("2026-09-02"));
    expect(validateSlotChoice("2026-09", parseSlotKey("3|7|0|2|0")!, w1, context)).toMatch(/já está escalado em MEDIÚNICA → PSICOF\. nesta data/);
    // Dirigente e passista da Mediúnica também contam (caso real: passista na quarta 13 e na sexta 15/01/2027).
    for (const key of ["5|3|0|4|0", "5|3|1|4|0"]) expect(validateSlotChoice("2026-09", parseSlotKey(key)!, w1, context)).toBe(medWeekMessage("2026-09-02"));
    const passista = { ...context, assignments: new Map([["3|7|1|13|0", w1]]) };
    expect(validateSlotChoice("2027-01", parseSlotKey("5|3|1|15|0")!, w1, passista)).toBe(medWeekMessage("2027-01-13"));
    // A quarta 13 não impede a sexta 08, que é da semana da quarta 06.
    expect(validateSlotChoice("2027-01", parseSlotKey("5|3|1|8|0")!, w1, passista)).toBeNull();
    // Grupo do Passe na sexta: permitido (o azul só informa).
    expect(validateSlotChoice("2026-09", parseSlotKey("5|4|1|4|0")!, w1, context)).toBeNull();
    // A ficha continua valendo.
    expect(validateSlotValue(parseSlotKey("5|3|2|4|0")!, w1, context)).toBeNull();
  });

  it("recusa trabalhador sem função, sem aprovação ou estudo de outro tipo", () => {
    const context = { assignments: new Map(), workers: team(1, ["Passista"]), speakers, studies };
    expect(validateSlotValue(parseSlotKey("3|0|0|2|0")!, w1, context)).toMatch(/sem a função Recepcionista/);
    expect(validateSlotValue(parseSlotKey("3|0|0|2|0")!, `w:${uuid(77)}`, context)).toMatch(/sem aprovação/);
    expect(validateSlotValue(parseSlotKey("3|2|2|2|0")!, `t:${uuid(802)}`, context)).toMatch(/incompatível/);
    expect(validateSlotValue(parseSlotKey("5|1|2|4|0")!, FREE_THEME, context)).toBeNull();
    expect(validateSlotValue(parseSlotKey("3|2|2|2|0")!, FREE_THEME, context)).toMatch(/incompatível/);
    expect(validateSlotValue(parseSlotKey("3|0|0|2|0")!, "", context)).toBeNull();
  });

  it("tema da palestra pública: tema livre, tema de palestra, roteiro do ESE ou tema digitado", () => {
    const context = { assignments: new Map(), workers: team(1), speakers, studies };
    for (const tema of ["5|1|2|4|0", "0|0|2|6|0"]) { // sexta e domingo
      const slot = parseSlotKey(tema)!;
      expect(validateSlotValue(slot, FREE_THEME, context)).toBeNull();
      expect(validateSlotValue(slot, `t:${uuid(801)}`, context)).toBeNull(); // tema de palestra
      expect(validateSlotValue(slot, `t:${uuid(800)}`, context)).toBeNull(); // roteiro do ESE
      expect(validateSlotValue(slot, `t:${uuid(802)}`, context)).toMatch(/incompatível/); // MEP não
      expect(validateSlotValue(slot, "txt:A caridade segundo Paulo", context)).toBeNull();
      expect(validateSlotValue(slot, "txt:a", context)).toMatch(/2 a 120/);
      expect(validateSlotValue(slot, `txt:${"x".repeat(THEME_MAX + 1)}`, context)).toMatch(/2 a 120/);
      expect(validateSlotValue(slot, "txt: espaço sobrando ", context)).toMatch(/2 a 120/);
    }
    // Fora da palestra nada muda: tema digitado e roteiro do ESE no ESDE/MEP continuam recusados.
    expect(validateSlotValue(parseSlotKey("3|2|2|2|0")!, "txt:Tema qualquer", context)).toMatch(/incompatível/);
    expect(validateSlotValue(parseSlotKey("3|5|2|2|0")!, `t:${uuid(800)}`, context)).toMatch(/incompatível/);
    expect(validateSlotValue(parseSlotKey("4|0|2|3|0")!, `t:${uuid(800)}`, context)).toMatch(/incompatível/);
    expect(validateSlotValue(parseSlotKey("3|2|2|2|0")!, `t:${uuid(800)}`, context)).toBeNull(); // ESE da quarta
  });

  // Pasta O Livro dos Espíritos (le: true): estudos de qualquer tipo; fora dela, só o tipo Obra.
  const book = [
    ...studies,
    { id: uuid(803), type: "OBRA", code: "", title: "Nosso Lar" },
    { id: uuid(804), type: "OUTRO", code: "LE 001", title: "Deus", le: true },
    { id: uuid(805), type: "OBRA", code: "LE 002", title: "Provas da existência de Deus", le: true },
    { id: uuid(806), type: "OUTRO", code: "LE 003", title: "Atributos da Divindade", le: true },
    { id: uuid(807), type: "OBRA", code: "OBRA 002", title: "Fora da pasta" }
  ];

  it("estudo de obra do sábado: estudo digitado, estudos da pasta O Livro dos Espíritos e do tipo Obra", () => {
    const context = { assignments: new Map(), workers: team(1), speakers, studies: book };
    const slot = parseSlotKey("6|0|2|5|0")!;
    expect(validateSlotValue(slot, "txt:O Livro dos Espíritos — questões 1 a 10", context)).toBeNull();
    expect(validateSlotValue(slot, "txt:a", context)).toMatch(/Estudo digitado inválido.*2 a 120/);
    expect(validateSlotValue(slot, `t:${uuid(803)}`, context)).toBeNull(); // tipo Obra
    expect(validateSlotValue(slot, `t:${uuid(804)}`, context)).toBeNull(); // pasta LE, tipo Outro
    expect(validateSlotValue(slot, `t:${uuid(800)}`, context)).toMatch(/incompatível/); // roteiro do ESE não
    expect(validateSlotValue(slot, FREE_THEME, context)).toMatch(/incompatível/); // Tema Livre é só da palestra
    // Estar na pasta LE não serve para as outras atividades.
    expect(validateSlotValue(parseSlotKey("3|2|2|2|0")!, `t:${uuid(804)}`, context)).toMatch(/incompatível/);
  });

  it("estudo da pasta O Livro dos Espíritos: os sábados seguintes recebem os próximos da mesma pasta", () => {
    expect(studySequence(book, uuid(804), 3).map((s) => s.code)).toEqual(["LE 002", "LE 003"]);
    expect(studySequence(book, uuid(807), 3)).toEqual([]); // tipo Obra fora da pasta não puxa os da pasta
  });

  // Pasta MEP (mep: true): estudos de qualquer tipo; fora dela, só o tipo MEP.
  const mep = [
    ...studies,
    { id: uuid(810), type: "OUTRO", code: "MEP 01", title: "Mediunidade: conceito", mep: true },
    { id: uuid(811), type: "MEP", code: "MEP 02", title: "Médiuns: classificação", mep: true },
    { id: uuid(812), type: "TREINAMENTO", code: "MEP 03", title: "Educação mediúnica", mep: true },
    { id: uuid(813), type: "OBRA", code: "LE 004", title: "Da pasta LE", le: true }
  ];

  it("roteiro do MEP da quinta: roteiro digitado, estudos da pasta MEP e do tipo MEP", () => {
    const context = { assignments: new Map(), workers: team(1), speakers, studies: mep };
    const slot = parseSlotKey("4|0|2|3|0")!;
    expect(validateSlotValue(slot, "txt:Roteiro 5 — Mediunidade na Bíblia", context)).toBeNull();
    expect(validateSlotValue(slot, "txt:a", context)).toMatch(/Roteiro digitado inválido.*2 a 120/);
    expect(validateSlotValue(slot, `t:${uuid(802)}`, context)).toBeNull(); // tipo MEP fora da pasta
    expect(validateSlotValue(slot, `t:${uuid(810)}`, context)).toBeNull(); // pasta MEP, tipo Outro
    expect(validateSlotValue(slot, `t:${uuid(813)}`, context)).toMatch(/incompatível/); // pasta LE não
    expect(validateSlotValue(slot, FREE_THEME, context)).toMatch(/incompatível/);
    // Estar na pasta MEP não serve para as outras atividades, e o texto digitado continua recusado no ESE e no ESDE.
    expect(validateSlotValue(parseSlotKey("6|0|2|5|0")!, `t:${uuid(810)}`, context)).toMatch(/incompatível/);
    expect(validateSlotValue(parseSlotKey("3|5|2|2|0")!, "txt:Tema qualquer", context)).toMatch(/incompatível/);
  });

  it("estudo da pasta MEP: as quintas seguintes recebem os próximos da mesma pasta", () => {
    expect(studySequence(mep, uuid(810), 3).map((s) => s.code)).toEqual(["MEP 02", "MEP 03"]);
    expect(studySequence(mep, uuid(802), 3)).toEqual([]); // tipo MEP fora da pasta não puxa os da pasta
  });

  it("tema digitado: limpa espaços e recusa o curto, o longo e caractere de controle", () => {
    expect(typedThemeValue("  A   caridade\n segundo Paulo ")).toBe("txt:A caridade segundo Paulo");
    expect(typedThemeValue("a")).toBeNull();
    expect(typedThemeValue("x".repeat(THEME_MAX + 1))).toBeNull();
    expect(typedThemeValue(`tema${String.fromCharCode(1)}oculto`)).toBeNull();
    expect(typedThemeText("txt:Perdão")).toBe("Perdão");
    expect(themeLabel(FREE_THEME)).toBe("TEMA LIVRE");
    expect(themeLabel("txt:Perdão")).toBe("Perdão");
    expect(themeLabel(`t:${uuid(800)}`)).toBeNull();
  });

  it("posições adicionais só onde o mock permite", () => {
    expect(canAddExtra({ dow: 5, si: 4, ri: 1 })).toBe(true); // GRUPO DO PASSE → PASSISTAS
    expect(canAddExtra({ dow: 5, si: 4, ri: 0 })).toBe(false); // COORD. (Passista)
    expect(canAddExtra({ dow: 5, si: 3, ri: 1 })).toBe(false); // MEDIÚNICA → PASSIT.
    expect(canAddExtra({ dow: 3, si: 0, ri: 0 })).toBe(true); // RECEPÇÃO
    expect(canAddExtra({ dow: 0, si: 1, ri: 2 })).toBe(true); // PSICOF.
    expect(canAddExtra({ dow: 3, si: 1, ri: 0 })).toBe(false); // ENTREVISTA
    expect(canAddExtra({ dow: 1, si: 0, ri: 3 })).toBe(true); // SEGUNDA → DIALOGADOR
  });
});

describe("linha DIALOGADOR da segunda-feira", () => {
  it("entra no fim do modelo (as chaves gravadas não mudam) e aparece abaixo do PASSISTA", () => {
    const section = TEMPLATES[1][0];
    expect(section.r.map(([label]) => label)).toEqual(["DIRIG.", "PASSISTA", "PSICOF.", "DIALOGADOR"]);
    expect(rowOrder(section).map((ri) => section.r[ri][0])).toEqual(["DIRIG.", "PASSISTA", "DIALOGADOR", "PSICOF."]);
    expect(roleOf({ dow: 1, si: 0, ri: 2 }).type).toBe("Psicofônico");
    expect(roleOf({ dow: 1, si: 0, ri: 3 })).toMatchObject({ label: "DIALOGADOR", type: "Dialogador", min: 1 });
    // Só a segunda ganha a linha; domingo, quarta e sexta continuam como antes.
    for (const dow of [0, 3, 5]) expect(TEMPLATES[dow].flatMap((s) => s.r).some(([, type]) => type === "Dialogador")).toBe(false);
    expect(rowOrder(TEMPLATES[0][1])).toEqual([0, 1, 2]);
  });

  it("a geração escala só quem tem Dialogador e segunda-feira na ficha", () => {
    const dialog = { id: uuid(50), name: "Dialogadora", functions: ["Dialogador"], days: [1] };
    const sunday = { id: uuid(51), name: "Só domingo", functions: ["Dialogador"], days: [0] };
    const scale = buildScale("2026-12", [...team(10, ["Passista", "Psicofônico", "Dirigente de Reunião"]), dialog, sunday], [], []);
    for (const day of monthDays("2026-12", 1)) expect(scale.get(`1|0|3|${day}|0`)).toBe(`w:${dialog.id}`);
    expect([...scale.values()]).not.toContain(`w:${sunday.id}`);
    expect(findConflicts(scale)).toEqual([]);
  });

  it("quem tem duas funções vai primeiro para o DIALOGADOR (linha que aparece antes do PSICOF.)", () => {
    const both = { id: uuid(60), name: "Ana", functions: ["Dialogador", "Psicofônico"], days: [1] };
    const scale = buildScale("2026-12", [both], [], []);
    expect(scale.get("1|0|3|7|0")).toBe(`w:${both.id}`);
    expect(scale.get("1|0|2|7|0")).toBe("");
  });

  it("escolha manual e fixo seguem a ficha, como nas outras linhas", () => {
    const dialog = { id: uuid(70), name: "Bia", functions: ["Dialogador"], days: [1] };
    const context = { assignments: new Map<string, string>(), workers: [dialog], speakers: [], studies: [] };
    expect(validateSlotChoice("2026-12", parseSlotKey("1|0|3|7|0")!, `w:${dialog.id}`, context)).toBeNull();
    expect(validateSlotChoice("2026-12", parseSlotKey("1|0|2|7|0")!, `w:${dialog.id}`, context)).toMatch(/sem a função Psicofônico/);
    expect(validateFixed({ dow: 1, si: 0, ri: 3, pos: 0 }, dialog, new Map())).toBeNull();
    expect(validateFixed({ dow: 1, si: 0, ri: 3, pos: 1 }, dialog, new Map())).toBeNull(); // adicional
  });
});

describe("RN-ESC-001 — exclusividade semanal da Mediúnica", () => {
  const workers = team(40);
  const x = workers[5];
  const wx = `w:${x.id}`;
  const medOn = (scale: Map<string, string>, ym: string, dow: number, day: number) =>
    [...scale].filter(([k]) => { const s = parseSlotKey(k)!; return s.dow === dow && s.day === day && isWeeklyMed(s); }).map(([, v]) => v);

  it("semana de segunda a domingo, mesmo virando mês e ano", () => {
    expect(weekStart("2026-12-30")).toBe("2026-12-28");
    expect(weekStart("2027-01-01")).toBe("2026-12-28");
    expect(weekStart("2027-01-03")).toBe("2026-12-28");
    expect(weekStart("2027-01-04")).toBe("2027-01-04");
    expect(monthWeekRange("2027-01")).toEqual({ from: "2026-12-28", to: "2027-01-31" });
    expect(monthWeekRange("2026-12")).toEqual({ from: "2026-11-30", to: "2027-01-03" });
  });

  it("toda a Mediúnica de quarta e sexta entra na regra, e só ela; o banco depende do rótulo MEDIÚNICA", () => {
    for (const [dow, sections] of Object.entries(TEMPLATES)) {
      sections.forEach((section, si) => section.r.forEach(([label, type], ri) => {
        const labeled = `${section.n} → ${label}`.startsWith("MEDIÚNICA → ") && (dow === "3" || dow === "5");
        expect(isWeeklyMed({ dow: Number(dow), si, ri })).toBe(labeled);
        if (type === "Psicofônico" && (dow === "3" || dow === "5")) expect(labeled).toBe(true);
      }));
    }
  });

  it("cores: verde disponível, azul já psicofônico na semana, vermelho já escalado na data", () => {
    const assignments = new Map([["3|7|2|2|0", wx], ["3|7|2|2|1", ""], ["5|3|2|4|0", ""], ["5|3|1|4|0", ""], ["5|0|0|4|0", ""]]);
    const ctx = { assignments };
    expect(slotAvailability("2026-09", parseSlotKey("5|3|2|4|0")!, workers[6].id, ctx)).toMatchObject({ color: "green", blocked: false });
    expect(slotAvailability("2026-09", parseSlotKey("5|3|2|4|0")!, x.id, ctx)).toMatchObject({
      color: "blue", blocked: true, needsAuthorization: true, note: "Mediúnica em 02/09 (QUARTA-FEIRA) · PSICOF.",
      message: "Este trabalhador já está escalado na Mediúnica de quarta-feira (02/09) desta semana. Quem trabalha na Mediúnica da quarta não trabalha na da sexta da mesma semana, nem o contrário, a não ser com autorização da Doutrina."
    });
    expect(slotAvailability("2026-09", parseSlotKey("5|4|1|4|0")!, x.id, ctx)).toMatchObject({ color: "blue", blocked: false });
    expect(slotAvailability("2026-09", parseSlotKey("3|7|2|2|1")!, x.id, ctx)).toMatchObject({ color: "red", blocked: true });
    // A própria posição não conta contra a pessoa.
    expect(slotAvailability("2026-09", parseSlotKey("3|7|2|2|0")!, x.id, ctx)).toMatchObject({ color: "green" });
    // Domingo e segunda (funcionamento interno) não bloqueiam.
    const sunday = { assignments: new Map([["0|1|2|6|0", wx]]) };
    expect(slotAvailability("2026-08", parseSlotKey("3|7|2|26|0")!, x.id, { assignments: new Map([["1|0|2|24|0", wx]]) })).toMatchObject({ color: "green" });
    expect(slotAvailability("2026-09", parseSlotKey("5|3|2|4|0")!, x.id, sunday)).toMatchObject({ color: "green" });
    // E o contrário: quem é psicofônico na quarta ou na sexta fica verde no domingo e na segunda (só a ficha conta).
    const weekday = { assignments: new Map([["3|7|2|2|0", wx], ["0|1|2|6|0", ""], ["0|2|1|6|0", ""], ["0|0|0|6|0", ""]]) };
    for (const key of ["0|1|2|6|0", "0|2|1|6|0", "0|0|0|6|0"]) {
      expect(slotAvailability("2026-09", parseSlotKey(key)!, x.id, weekday)).toMatchObject({ color: "green", blocked: false, note: "", message: "" });
    }
    const friday = { assignments: new Map([["5|3|2|4|0", wx], ["0|1|2|6|0", ""]]) };
    expect(slotAvailability("2026-09", parseSlotKey("0|1|2|6|0")!, x.id, friday)).toMatchObject({ color: "green" });
    expect(validateSlotChoice("2026-09", parseSlotKey("0|1|2|6|0")!, wx, { ...friday, workers, speakers, studies })).toBeNull();
  });

  it("vale entre meses: quarta 30/12/2026 bloqueia a sexta 01/01/2027 e vice-versa", () => {
    const jan = { assignments: new Map([["5|3|2|1|0", ""]]), outside: [{ date: "2026-12-30", workerId: x.id }] };
    expect(slotAvailability("2027-01", parseSlotKey("5|3|2|1|0")!, x.id, jan)).toMatchObject({ color: "blue", blocked: true });
    expect(validateSlotChoice("2027-01", parseSlotKey("5|3|2|1|0")!, wx, { ...jan, workers, speakers, studies })).toMatch(/de quarta-feira \(30\/12\) desta semana/);
    const dec = { assignments: new Map([["3|7|2|30|0", ""]]), outside: [{ date: "2027-01-01", workerId: x.id }] };
    expect(validateSlotChoice("2026-12", parseSlotKey("3|7|2|30|0")!, wx, { ...dec, workers, speakers, studies })).toMatch(/de sexta-feira \(01\/01\) desta semana/);
    // Na conferência, a pendência mostra a data do outro mês.
    expect(findConflicts(new Map([["5|3|2|1|0", wx]]), "2027-01", jan.outside)).toMatchObject([{ type: "med_week", keys: ["5|3|2|1|0"], outsideDates: ["2026-12-30"] }]);
  });

  it("a geração respeita os meses vizinhos, nas duas ordens", () => {
    // Quem a geração poria como psicofônico na sexta 01/01/2027 fica de fora se já estiver na quarta 30/12/2026.
    const plain = buildScale("2027-01", workers, speakers, studies);
    const fridayIds = medOn(plain, "2027-01", 5, 1).map((v) => v.slice(2));
    expect(fridayIds.length).toBe(6); // dirigente, passista e 4 psicofônicos
    const jan = buildScale("2027-01", workers, speakers, studies, new Map(), fridayIds.map((id) => ({ date: "2026-12-30", workerId: id })));
    expect(medOn(jan, "2027-01", 5, 1).filter((v) => fridayIds.includes(v.slice(2)))).toEqual([]);
    expect(medOn(jan, "2027-01", 5, 1).every((v) => v.startsWith("w:"))).toBe(true);
    // Dezembro gerado depois: a quarta 30/12 não pega quem já está na sexta 01/01.
    const plainDec = buildScale("2026-12", workers, speakers, studies);
    const wedIds = medOn(plainDec, "2026-12", 3, 30).map((v) => v.slice(2));
    const dec = buildScale("2026-12", workers, speakers, studies, new Map(), wedIds.map((id) => ({ date: "2027-01-01", workerId: id })));
    expect(medOn(dec, "2026-12", 3, 30).filter((v) => wedIds.includes(v.slice(2)))).toEqual([]);
    expect(findConflicts(dec, "2026-12", wedIds.map((id) => ({ date: "2027-01-01", workerId: id })))).toEqual([]);
  });

  it("psicofônico fixo na sexta nunca é sorteado para a quarta; o fixo fica de fora na semana já ocupada", () => {
    const fri = fixedKey({ dow: 5, si: 3, ri: 2, pos: 0 });
    const scale = buildScale("2027-01", workers, speakers, studies, new Map([[fri, x.id]]), [{ date: "2026-12-30", workerId: x.id }]);
    for (const day of monthDays("2027-01", 3)) expect(medOn(scale, "2027-01", 3, day)).not.toContain(wx);
    // 01/01: já era psicofônico na quarta 30/12 — o fixo não entra; nas outras sextas, entra.
    expect(scale.get(slotKey({ dow: 5, si: 3, ri: 2, day: 1, pos: 0 }))).not.toBe(wx);
    expect(medOn(scale, "2027-01", 5, 1)).not.toContain(wx);
    for (const day of monthDays("2027-01", 5).slice(1)) expect(scale.get(slotKey({ dow: 5, si: 3, ri: 2, day, pos: 0 }))).toBe(wx);
    expect(findConflicts(scale, "2027-01", [{ date: "2026-12-30", workerId: x.id }])).toEqual([]);
  });
});

describe("autorização da Doutrina e folha única da Mediúnica", () => {
  const workers = team(40);
  const w = `w:${workers[0].id}`;

  it("a autorização libera só a pessoa e a semana autorizadas; nunca duas funções na mesma data", () => {
    const authorized = authorizedWeeks([{ worker_id: workers[0].id, week: "2027-01-11" }]);
    const context = { assignments: new Map([["3|7|1|13|0", w], ["3|7|1|20|0", w]]), workers, speakers, studies, authorized };
    expect(validateSlotChoice("2027-01", parseSlotKey("5|3|1|15|0")!, w, context)).toBeNull();
    expect(validateSlotChoice("2027-01", parseSlotKey("5|3|1|22|0")!, w, context)).toBe(medWeekMessage("2027-01-20"));
    expect(validateSlotChoice("2027-01", parseSlotKey("3|0|0|13|0")!, w, context)).toMatch(/nesta data/);
    const both = new Map([["3|7|1|13|0", w], ["5|3|1|15|0", w]]);
    expect(findConflicts(both, "2027-01")).toMatchObject([{ type: "med_week" }]);
    expect(findConflicts(both, "2027-01", [], authorized)).toEqual([]);
  });

  it("janeiro de 2027: a sexta 08 fica na coluna da quarta 06, e a sexta 01 na da quarta 30/12", () => {
    const [mon, wed, fri] = medSheetBlocks("2027-01");
    expect([mon.dow, wed.dow, fri.dow]).toEqual([1, 3, 5]);
    expect([mon, wed, fri].map((b) => TEMPLATES[b.dow][b.si].n)).toEqual(["MEDIÚNICA — FUNCIONAMENTO INTERNO", "MEDIÚNICA", "MEDIÚNICA"]);
    expect(mon.dates.map((d) => d.date)).toEqual(["2026-12-28", "2027-01-04", "2027-01-11", "2027-01-18", "2027-01-25"]);
    expect(wed.dates.map((d) => d.date)).toEqual(["2026-12-30", "2027-01-06", "2027-01-13", "2027-01-20", "2027-01-27"]);
    expect(fri.dates.map((d) => d.day)).toEqual([1, 8, 15, 22, 29]);
    expect(wed.dates.map((d) => d.inMonth)).toEqual([false, true, true, true, true]);
    expect(pairedMeetingLabel("2027-01", 5, 8)).toBe("semana da quarta 06/01");
    expect(pairedMeetingLabel("2027-01", 3, 6)).toBe("semana da sexta 08/01");
    expect(pairedMeetingLabel("2027-01", 0, 3)).toBe("");
  });
});

describe("frequência da Doutrina", () => {
  it("aceita só atividades do dia da semana dentro do mês", () => {
    expect(isValidAttendanceCell("2026-09", "2026-09-02", "rec_primeira")).toBe(true);
    expect(isValidAttendanceCell("2026-09", "2026-09-02", "mep")).toBe(false);
    expect(isValidAttendanceCell("2026-09", "2026-09-01", "mediunica")).toBe(false);
    expect(isValidAttendanceCell("2026-09", "2026-10-07", "mediunica")).toBe(false);
  });

  it("sexta: até novembro de 2026 vale o formato antigo; de dezembro em diante, o grupo Recepção / Atendimento", () => {
    expect(isValidAttendanceCell("2026-11", "2026-11-06", "recepcao")).toBe(true);
    expect(isValidAttendanceCell("2026-11", "2026-11-06", "entrevista")).toBe(true);
    expect(isValidAttendanceCell("2026-11", "2026-11-06", "rec_primeira")).toBe(false);
    expect(isValidAttendanceCell("2026-12", "2026-12-04", "rec_primeira")).toBe(true);
    expect(isValidAttendanceCell("2026-12", "2026-12-04", "rec_sem_ficha")).toBe(true);
    expect(isValidAttendanceCell("2026-12", "2026-12-04", "recepcao")).toBe(false);
    expect(isValidAttendanceCell("2026-12", "2026-12-04", "entrevista")).toBe(false);
    expect(isValidAttendanceCell("2026-11", "2026-11-06", "palestra")).toBe(true);
    expect(isValidAttendanceCell("2027-01", "2027-01-01", "palestra")).toBe(true);
    // Grupo do Passe saiu da sexta em dezembro; quarta e domingo continuam com ele.
    expect(isValidAttendanceCell("2026-11", "2026-11-06", "grupo_passe")).toBe(true);
    expect(isValidAttendanceCell("2026-12", "2026-12-18", "grupo_passe")).toBe(false);
    expect(isValidAttendanceCell("2026-12", "2026-12-16", "grupo_passe")).toBe(true);
    expect(isValidAttendanceCell("2026-12", "2026-12-20", "grupo_passe")).toBe(true);
    expect(attendanceStats([{ date: "2026-12-18", row_id: "grupo_passe", value: 4 }, { date: "2026-12-18", row_id: "palestra", value: 15 }]).total).toBe(15);
  });

  it("calcula total, média por encontro e maior público", () => {
    const stats = attendanceStats([
      { date: "2026-09-02", row_id: "ese_g1", value: 10 },
      { date: "2026-09-02", row_id: "mediunica", value: 5 },
      { date: "2026-09-04", row_id: "palestra", value: 40 },
      { date: "2026-09-09", row_id: "ese_g1", value: 0 }
    ]);
    expect(stats).toMatchObject({ encounters: 2, total: 55, average: 28, max: { date: "2026-09-04", total: 40 } });
  });

  it("a Recepção / Atendimento de quarta e de sexta fica fora do total do dia e do mês", () => {
    const stats = attendanceStats([
      { date: "2026-12-02", row_id: "rec_primeira", value: 1 },
      { date: "2026-12-02", row_id: "rec_continuacao", value: 7 },
      { date: "2026-12-02", row_id: "rec_reentrevista", value: 4 },
      { date: "2026-12-02", row_id: "ese_g1", value: 20 },
      { date: "2026-12-02", row_id: "grupo_passe", value: 4 },
      { date: "2026-12-04", row_id: "rec_primeira", value: 3 },
      { date: "2026-12-04", row_id: "palestra", value: 33 },
      // Linhas antigas da sexta lançadas em dezembro: ficam guardadas, mas não somam.
      { date: "2026-12-04", row_id: "recepcao", value: 6 },
      { date: "2026-12-11", row_id: "entrevista", value: 12 },
      { date: "2026-12-09", row_id: "rec_sem_ficha", value: 2 }
    ]);
    expect(stats.perDay["2026-12-02"]).toBe(24);
    expect(stats.perDay["2026-12-04"]).toBe(33);
    // Dia só com recepção (ou só com linha antiga) não conta como encontro.
    expect(stats).toMatchObject({ encounters: 2, total: 57 });
  });

  it("nos meses antigos a Recepção e a Entrevista de sexta continuam somando", () => {
    const stats = attendanceStats([
      { date: "2026-11-06", row_id: "recepcao", value: 6 },
      { date: "2026-11-06", row_id: "palestra", value: 33 },
      { date: "2026-11-06", row_id: "entrevista", value: 4 }
    ]);
    expect(stats).toMatchObject({ encounters: 1, total: 43 });
  });
});

const route = vi.hoisted(() => ({
  month: null as null | { id: string; status: string; reviewed: boolean; version: number },
  assignments: new Map<string, string>(),
  inserted: [] as [string, string][],
  statusUpdates: [] as string[],
  audits: [] as string[],
  canEdit: true,
  fixed: [] as { id: string; key: string; worker_id: string; worker_name: string; section_name: string; role_label: string; created_at: string; created_by_name: string }[],
  outside: [] as { date: string; workerId: string }[],
  authorizations: [] as { worker_id: string; week: string; reason: string; authorized_by: string; authorized_at: string }[],
  canAuthorize: true,
  recess: [] as { date: string; kind: "recesso" | "encerramento_evangelizacao" | "confraternizacao" }[]
}));

vi.mock("@/lib/csrf", () => ({ assertSameOrigin: () => undefined }));
vi.mock("@/lib/auth", () => ({ requireActor: async () => ({ id: uuid(1), name: "Coord", departments: ["doutrina"] }) }));
vi.mock("@/lib/audit", () => ({ appendAudit: async (_: unknown, input: { action: string }) => { route.audits.push(input.action); } }));
vi.mock("@/lib/db", () => ({
  transaction: async (work: (client: unknown) => Promise<unknown>) => work({
    query: async (text: string, values: unknown[]) => {
      if (text.includes("insert into app.scale_months")) {
        route.month = { id: "m1", status: "generated", reviewed: false, version: (route.month?.version ?? 0) + 1 };
        return { rows: [{ id: "m1" }] };
      }
      if (text.startsWith("delete from app.scale_assignments")) {
        const count = route.assignments.size;
        route.assignments = new Map();
        return { rowCount: count, rows: [] };
      }
      if (text.includes("update app.scale_months")) {
        const status = text.includes("status='in_review'") ? "in_review" : text.includes("status='deleted'") ? "deleted" : String(values[1]);
        route.statusUpdates.push(status);
        route.month = { ...route.month!, status, version: route.month!.version + 1 };
        return { rows: [{ version: route.month.version }] };
      }
      throw new Error(`SQL não simulado: ${text}`);
    }
  })
}));
vi.mock("@/lib/doutrina-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/doutrina-data")>();
  const { AuthorizationError } = await import("@/lib/errors");
  return {
    ...actual,
    requireDoutrina: async (_: unknown, action: string) => { if (action === "update" && !route.canEdit) throw new AuthorizationError(); },
    canEditDoutrina: async () => route.canEdit,
    loadScaleOptions: async () => ({ workers: team(40), speakers, studies }),
    loadFixed: async () => route.fixed,
    lockScales: async () => undefined,
    loadMedOutside: async () => route.outside,
    loadRecess: async () => route.recess,
    loadAuthorizations: async () => route.authorizations,
    canAuthorizeWeek: async () => route.canAuthorize,
    pruneAuthorizations: async () => undefined,
    saveAuthorization: async (_: unknown, worker_id: string, week: string, reason: string) => {
      route.authorizations.push({ worker_id, week, reason, authorized_by: "Coord", authorized_at: "" });
    },
    loadScale: async () => ({ month: route.month, assignments: route.assignments, edited: new Set(), extras: new Set() }),
    insertSlots: async (_: unknown, __: string, ___: string, slots: [string, string][]) => {
      for (const [key, value] of slots) route.assignments.set(key, value);
      route.inserted.push(...slots);
    }
  };
});

const scaleRoute = await import("@/app/api/doutrina/scale/route");
const post = (body: object) => scaleRoute.POST(new Request("https://app.test/x", { method: "POST", body: JSON.stringify({ month: "2026-09", ...body }) }));
const patch = (body: object) => scaleRoute.PATCH(new Request("https://app.test/x", { method: "PATCH", body: JSON.stringify({ month: "2026-09", ...body }) }));

describe("trabalhadores fixos", () => {
  const workers = team(40);
  const ana = workers[29];

  it("fixo fica na mesma posição em todas as semanas e já conta na divisão do mês", () => {
    const mep = fixedKey({ dow: 4, si: 0, ri: 0, pos: 0 });
    const scale = buildScale("2026-10", workers, speakers, studies, new Map([[mep, ana.id]]));
    for (const day of monthDays("2026-10", 4)) expect(scale.get(slotKey({ dow: 4, si: 0, ri: 0, day, pos: 0 }))).toBe(`w:${ana.id}`);
    // Sem fixo, Ana teria mais escalas em outros dias do que tem agora.
    const count = (m: Map<string, string>) => [...m.values()].filter((v) => v === `w:${ana.id}`).length;
    expect(count(scale)).toBeLessThanOrEqual(count(buildScale("2026-10", workers, speakers, studies)) + monthDays("2026-10", 4).length);
    expect(findConflicts(scale)).toEqual([]);
  });

  it("sem fixos o resultado é o mesmo de antes", () => {
    expect([...buildScale("2026-10", workers, speakers, studies, new Map())]).toEqual([...buildScale("2026-10", workers, speakers, studies)]);
  });

  it("psicofônico fixo na quarta folga na sexta da mesma semana", () => {
    const wed = fixedKey({ dow: 3, si: 7, ri: 2, pos: 0 });
    const scale = buildScale("2026-10", workers, speakers, studies, new Map([[wed, ana.id]]));
    // 02/10 fica de fora: a quarta daquela semana (30/09) é do mês anterior.
    const friday = [...scale].filter(([k, v]) => v === `w:${ana.id}` && parseSlotKey(k)!.dow === 5 && parseSlotKey(k)!.day > 2 && roleOf(parseSlotKey(k)!).type === "Psicofônico");
    expect(friday).toEqual([]);
  });

  it("valida a marcação do fixo", () => {
    const only = { ...ana, functions: ["Passista"], days: [1] };
    expect(parseFixedKey("1|0|1|0")).toEqual({ dow: 1, si: 0, ri: 1, pos: 0 });
    expect(parseFixedKey("1|0|1")).toBeNull();
    expect(validateFixed({ dow: 1, si: 0, ri: 1, pos: 0 }, only, new Map())).toBeNull();
    expect(validateFixed({ dow: 1, si: 0, ri: 2, pos: 0 }, only, new Map())).toMatch(/não tem a função Psicofônico/);
    expect(validateFixed({ dow: 3, si: 6, ri: 2, pos: 0 }, only, new Map())).toMatch(/dia disponível/);
    expect(validateFixed({ dow: 4, si: 0, ri: 2, pos: 0 }, ana, new Map())).toMatch(/não podem ser fixos/);
    expect(validateFixed({ dow: 1, si: 0, ri: 1, pos: 5 }, only, new Map())).toMatch(/Posição inválida/);
    expect(validateFixed({ dow: 1, si: 0, ri: 1, pos: 0 }, undefined, new Map())).toMatch(/fora da Doutrina/);
    expect(validateFixed({ dow: 1, si: 0, ri: 2, pos: 0 }, ana, new Map([["1|0|0|0", ana.id]]))).toMatch(/já está fixo/);
    // RN-ESC-001: fixo na Mediúnica da quarta não pode ser fixo na da sexta, em nenhuma linha; no Grupo do Passe da sexta pode.
    expect(validateFixed({ dow: 5, si: 3, ri: 2, pos: 0 }, ana, new Map([["3|7|2|0", ana.id]]))).toMatch(/fixo na Mediúnica de quarta-feira\. Quem trabalha na Mediúnica da quarta não trabalha na da sexta/);
    expect(validateFixed({ dow: 3, si: 7, ri: 2, pos: 1 }, ana, new Map([["5|3|2|0", ana.id]]))).toMatch(/Mediúnica de sexta-feira/);
    expect(validateFixed({ dow: 5, si: 3, ri: 1, pos: 0 }, ana, new Map([["3|7|2|0", ana.id]]))).toMatch(/fixo na Mediúnica de quarta-feira/);
    expect(validateFixed({ dow: 5, si: 4, ri: 1, pos: 0 }, ana, new Map([["3|7|2|0", ana.id]]))).toBeNull();
    expect(validateFixed({ dow: 0, si: 1, ri: 2, pos: 0 }, ana, new Map([["3|7|2|0", ana.id]]))).toBeNull();
  });

  it("fixo antigo que não está valendo não bloqueia; o que está na escala continua bloqueando", () => {
    const recep = { dow: 3, si: 0, ri: 0, pos: 1 };
    const entrev = fixedKey({ dow: 3, si: 1, ri: 0, pos: 0 });
    const fixedNow = new Map([[entrev, ana.id]]);
    const days = monthDays("2026-11", 3);
    const inEntrev = (list: number[]) => new Map(list.map((day): [string, string] => [slotKey({ dow: 3, si: 1, ri: 0, day, pos: 0 }), `w:${ana.id}`]));
    const empty = new Map(days.map((day): [string, string] => [slotKey({ dow: 3, si: 1, ri: 0, day, pos: 0 }), ""]));
    const both = { ...ana, functions: ["Recepcionista", "Entrevistador"], days: [3] };

    // Fora da folha em todas as semanas: dá lugar ao novo.
    expect(supersededFixed(recep, both, fixedNow, { ym: "2026-11", assignments: empty })).toEqual([entrev]);
    // Em pelo menos uma semana continua lá: o aviso é verdadeiro e fica.
    expect(supersededFixed(recep, both, fixedNow, { ym: "2026-11", assignments: new Map([...empty, ...inEntrev([days[2]])]) })).toEqual([]);
    // Sem escala aberta para comparar, não mexe.
    expect(supersededFixed(recep, both, fixedNow)).toEqual([]);
    // A ficha já não tem a função: a geração ignora esse fixo, então não bloqueia, mesmo estando na folha antiga.
    expect(supersededFixed(recep, { ...both, functions: ["Recepcionista"] }, fixedNow, { ym: "2026-11", assignments: inEntrev(days) })).toEqual([entrev]);
    // Outro dia da semana e outra pessoa não entram na conta.
    expect(supersededFixed({ ...recep, dow: 5 }, both, fixedNow, { ym: "2026-11", assignments: empty })).toEqual([]);
    expect(supersededFixed(recep, { ...both, id: uuid(998) }, fixedNow, { ym: "2026-11", assignments: empty })).toEqual([]);
  });

  it("fixo em posição adicional (recepção) entra em todas as semanas; onde não aceita adicional, recusa", () => {
    expect(validateFixed({ dow: 3, si: 0, ri: 0, pos: 2 }, ana, new Map())).toBeNull();
    expect(validateFixed({ dow: 3, si: 1, ri: 0, pos: 2 }, ana, new Map())).toMatch(/Posição inválida/);
    const scale = buildScale("2026-10", workers, speakers, studies, new Map([[fixedKey({ dow: 3, si: 0, ri: 0, pos: 2 }), ana.id]]));
    for (const day of monthDays("2026-10", 3)) expect(scale.get(slotKey({ dow: 3, si: 0, ri: 0, day, pos: 2 }))).toBe(`w:${ana.id}`);
  });
});

describe("API da escala", () => {
  beforeEach(() => {
    route.month = null;
    route.assignments = new Map();
    route.inserted = [];
    route.statusUpdates = [];
    route.audits = [];
    route.canEdit = true;
    route.fixed = [];
    route.outside = [];
    route.recess = [];
    route.authorizations = [];
    route.canAuthorize = true;
  });

  it("autorização: só a coordenação, com motivo; vale também para quem já estava nas duas reuniões", async () => {
    await post({ action: "generate" });
    const [wed] = monthDays("2026-09", 3);
    const [fri] = monthDays("2026-09", 5);
    const value = route.assignments.get(`3|7|1|${wed}|0`)!;
    for (const [k, v] of route.assignments) if (v === value && k.startsWith("5|") && k.split("|")[3] === String(fri)) route.assignments.set(k, "");
    const key = `5|3|1|${fri}|0`;
    route.assignments.set(key, value); // já escalado nas duas, como no caso de janeiro
    const version = route.month!.version;
    expect((await post({ action: "approve", version })).status).toBe(200);
    expect(route.month!.status).toBe("pending_issues");
    const now = () => route.month!.version;
    expect((await patch({ key, value, version: now(), authorize: " " })).status).toBe(400);
    route.canAuthorize = false;
    expect((await patch({ key, value, version: now(), authorize: "Falta de passista" })).status).toBe(403);
    expect(route.authorizations).toEqual([]);
    route.canAuthorize = true;
    expect((await patch({ key, value, version: now(), authorize: "Falta de passista" })).status).toBe(200);
    expect(route.authorizations).toMatchObject([{ worker_id: value.slice(2), week: "2026-08-31", reason: "Falta de passista" }]);
    expect(route.audits).toContain("Autorização da Doutrina: Mediúnica na quarta e na sexta da mesma semana");
    expect(await (await post({ action: "approve", version: now() })).json()).toMatchObject({ status: "approved" });
    // Pendência que surge depois de aprovada impede publicar.
    route.authorizations = [];
    expect((await post({ action: "publish", version: now() })).status).toBe(409);
  });

  it("gera, recusa gerar duas vezes sem confirmação e regenera", async () => {
    const first = await post({ action: "generate" });
    expect(first.status).toBe(200);
    expect(route.assignments.size).toBeGreaterThan(100);
    expect((await post({ action: "generate" })).status).toBe(409);
    expect((await post({ action: "regenerate", version: route.month!.version })).status).toBe(200);
    expect(route.audits).toEqual(["Geração de escala", "Falha em operação de escala", "Exclusão e nova geração de escala"]);
  });

  it("gerar de novo mantém os fixos e ignora quem não vale mais", async () => {
    const [a, b] = team(40);
    route.fixed = [
      { id: "f1", key: "4|0|0|0", worker_id: a.id, worker_name: a.name, section_name: "ESTUDO DO MEP", role_label: "DIRIG.", created_at: "", created_by_name: "" },
      { id: "f2", key: "1|0|0|0", worker_id: uuid(999), worker_name: "Afastado", section_name: "MEDIÚNICA", role_label: "DIRIG.", created_at: "", created_by_name: "" },
      { id: "f3", key: "4|0|1|0", worker_id: b.id, worker_name: b.name, section_name: "ESTUDO DO MEP", role_label: "EXP.", created_at: "", created_by_name: "" }
    ];
    const res = await post({ action: "generate" });
    expect(await res.json()).toMatchObject({ fixed: 2, skipped: ["Afastado (MEDIÚNICA → DIRIG.)"] });
    for (const day of monthDays("2026-09", 4)) {
      expect(route.assignments.get(`4|0|0|${day}|0`)).toBe(`w:${a.id}`);
      expect(route.assignments.get(`4|0|1|${day}|0`)).toBe(`w:${b.id}`);
    }
  });

  it("perfil só de leitura não gera", async () => {
    route.canEdit = false;
    expect((await post({ action: "generate" })).status).toBe(403);
    expect(route.assignments.size).toBe(0);
  });

  it("aprovação com conflito fica em pendências; publicar exige aprovada", async () => {
    await post({ action: "generate" });
    expect((await post({ action: "publish", version: route.month!.version })).status).toBe(409);
    const [first] = [...route.assignments].find(([key]) => key.startsWith("3|0|0|2|")) ?? [];
    const w = route.assignments.get(first!)!;
    route.assignments.set("3|1|0|2|0", w);
    const denied = await post({ action: "approve", version: route.month!.version });
    expect(await denied.json()).toMatchObject({ status: "pending_issues", approved: false });
    route.assignments.set("3|1|0|2|0", "");
    const approved = await post({ action: "approve", version: route.month!.version });
    expect(await approved.json()).toMatchObject({ status: "approved", approved: true });
    expect((await post({ action: "publish", version: route.month!.version })).status).toBe(200);
    expect(route.month!.status).toBe("published");
  });

  it("recusa operação com versão desatualizada", async () => {
    await post({ action: "generate" });
    expect((await post({ action: "check", version: 999 })).status).toBe(409);
  });

  it("edição manual valida a escolha e volta para conferência", async () => {
    await post({ action: "generate" });
    const version = route.month!.version;
    const bad = await patch({ key: "3|2|2|2|0", value: `t:${uuid(802)}`, version });
    expect(bad.status).toBe(409);
    const good = await patch({ key: "3|2|2|2|0", value: `t:${uuid(800)}`, version });
    expect(good.status).toBe(200);
    expect(route.month!.status).toBe("in_review");
  });

  it("troca manual: recusa psicofônico na outra reunião da semana (inclusive mês vizinho) e duas funções na data", async () => {
    await post({ action: "generate" });
    const [wed] = monthDays("2026-09", 3);
    const [fri] = monthDays("2026-09", 5);
    const onWed = route.assignments.get(`3|7|2|${wed}|0`)!;
    // Livre na sexta em outras funções, para o aviso ser o da regra da semana.
    for (const [k, v] of route.assignments) if (v === onWed && k.startsWith(`5|`) && k.split("|")[3] === String(fri)) route.assignments.set(k, "");
    const version = route.month!.version;
    const denied = await patch({ key: `5|3|2|${fri}|0`, value: onWed, version });
    expect(denied.status).toBe(409);
    expect((await denied.json()).error).toBe(medWeekMessage(`2026-09-${String(wed).padStart(2, "0")}`));
    const sameDay = await patch({ key: `3|0|0|${wed}|0`, value: onWed, version });
    expect(sameDay.status).toBe(409);
    expect((await sameDay.json()).error).toMatch(/nesta data/);
    // Sexta 25/09: quem está na quarta 23/09 é bloqueado; a semana de 30/09 + 02/10 conta com o mês seguinte.
    const lastWed = monthDays("2026-09", 3).at(-1)!;
    const free = team(40).find((w) => ![...route.assignments].some(([k, v]) => v === `w:${w.id}` && k.split("|")[0] === "3" && k.split("|")[3] === String(lastWed)))!;
    route.outside = [{ date: "2026-10-02", workerId: free.id }];
    const cross = await patch({ key: `3|7|2|${lastWed}|0`, value: `w:${free.id}`, version });
    expect(cross.status).toBe(409);
    expect((await cross.json()).error).toMatch(/de sexta-feira \(02\/10\) desta semana/);
    expect(route.assignments.get(`3|7|2|${lastWed}|0`)).not.toBe(`w:${free.id}`);
  });

  it("conferência aponta psicofônico na quarta e na sexta da mesma semana e não aprova", async () => {
    await post({ action: "generate" });
    const [wed] = monthDays("2026-09", 3);
    const [fri] = monthDays("2026-09", 5);
    route.assignments.set(`5|3|2|${fri}|0`, route.assignments.get(`3|7|2|${wed}|0`)!);
    const res = await post({ action: "approve", version: route.month!.version });
    const body = await res.json();
    expect(body).toMatchObject({ status: "pending_issues", approved: false });
    expect(body.review.conflicts.some((c: { type: string }) => c.type === "med_week")).toBe(true);
  });

  it("adicional: o trabalhador escolhido segue para as semanas seguintes do mês", async () => {
    await post({ action: "generate" });
    const [first, ...rest] = monthDays("2026-09", 3);
    route.assignments.set(`3|0|0|${first}|2`, "");
    // Alguém livre na 1ª quarta: duas funções na mesma data não são aceitas.
    const free = () => `w:${team(40).reverse().find((w) => ![...route.assignments].some(([k, v]) => v === `w:${w.id}` && k.startsWith("3|") && k.split("|")[3] === String(first)))!.id}`;
    const chosen = free();
    const res = await patch({ key: `3|0|0|${first}|2`, value: chosen, version: route.month!.version, series: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Segue para cada semana seguinte, menos onde já está escalado em outra atividade no dia.
    for (const day of rest) {
      const keys = [...route.assignments].filter(([k, v]) => k.startsWith(`3|0|0|${day}|`) && v === chosen);
      expect(keys.length).toBe(body.busyDays.includes(day) ? 0 : 1);
    }
    expect(body.followed + body.busyDays.length).toBe(rest.length);
    expect(body.followed).toBeGreaterThan(0);
    // Posição normal (não adicional) não se repete.
    const normal = await patch({ key: `3|1|0|${first}|0`, value: free(), version: route.month!.version, series: true });
    expect(normal.status).toBe(200);
    expect((await normal.json()).followed).toBe(0);
  });

  it("recesso: ninguém é escalado no dia, não conta como vaga e a edição é recusada", async () => {
    const [first, second] = monthDays("2026-09", 3);
    const [ana] = team(40);
    route.recess = [{ date: `2026-09-${String(second).padStart(2, "0")}`, kind: "recesso" }];
    route.fixed = [{ id: "f1", key: "3|1|0|0", worker_id: ana.id, worker_name: ana.name, section_name: "ENTREVISTA", role_label: "ENTREV.", created_at: "", created_by_name: "" }];
    const res = await post({ action: "generate" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.recess).toBe(1);
    const onRecess = (k: string) => { const s = parseSlotKey(k)!; return s.dow === 3 && s.day === second; };
    const slots = [...route.assignments].filter(([k]) => onRecess(k));
    // As posições existem (a folha mostra RECESSO), todas vazias, inclusive a do fixo.
    expect(slots.length).toBeGreaterThan(5);
    expect(slots.every(([, v]) => v === "")).toBe(true);
    expect(route.assignments.get(`3|1|0|${first}|0`)).toBe(`w:${ana.id}`);
    expect(body.missing).toBe([...route.assignments].filter(([k, v]) => !v && !onRecess(k)).length);

    const refused = await patch({ key: `3|1|0|${second}|0`, value: `w:${ana.id}`, version: route.month!.version });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "RECESS_DAY", error: expect.stringMatching(/^\d{2}\/09 é dia de recesso: a casa não abre e ninguém é escalado/) });
    // Evento da casa no lugar do recesso: mesma trava, com o nome do evento.
    route.recess = [{ date: `2026-09-${String(second).padStart(2, "0")}`, kind: "confraternizacao" }];
    const party = await patch({ key: `3|1|0|${second}|0`, value: `w:${ana.id}`, version: route.month!.version });
    expect(party.status).toBe(409);
    expect((await party.json()).error).toMatch(/^\d{2}\/09 é dia de Confraternização dos trabalhadores — café da manhã: não há escala e ninguém é escalado\. Para escalar, escolha “Escala normal”/);
    route.recess = [{ date: `2026-09-${String(second).padStart(2, "0")}`, kind: "recesso" }];
    const add = await scaleRoute.PUT(new Request("https://app.test/x", { method: "PUT", body: JSON.stringify({ month: "2026-09", op: "add", key: `3|0|0|${second}`, version: route.month!.version }) }));
    expect(add.status).toBe(409);

    // Adicional repetido nas semanas seguintes pula o recesso.
    route.assignments.set(`3|0|0|${first}|2`, "");
    const free = team(40).reverse().find((w) => ![...route.assignments].some(([k, v]) => v === `w:${w.id}` && k.startsWith("3|") && k.split("|")[3] === String(first)))!;
    const series = await patch({ key: `3|0|0|${first}|2`, value: `w:${free.id}`, version: route.month!.version, series: true });
    expect(series.status).toBe(200);
    expect((await series.json()).recessDays).toEqual([second]);
    expect([...route.assignments].filter(([k, v]) => onRecess(k) && v)).toEqual([]);
  });

  it("exclusão lógica mantém o mês e remove as posições", async () => {
    await post({ action: "generate" });
    expect((await post({ action: "delete", version: route.month!.version })).status).toBe(200);
    expect(route.month!.status).toBe("deleted");
    expect(route.assignments.size).toBe(0);
    expect((await post({ action: "check" })).status).toBe(404);
  });
});

describe("recesso na geração", () => {
  it("o dia fica com as mesmas posições, vazias, e ninguém (nem fixo) é escalado", () => {
    const workers = team(40);
    const day = monthDays("2026-10", 5)[1];
    const fixed = new Map([[fixedKey({ dow: 5, si: 3, ri: 2, pos: 0 }), workers[0].id]]);
    const normal = buildScale("2026-10", workers, speakers, studies, fixed);
    const scale = buildScale("2026-10", workers, speakers, studies, fixed, [], new Set([day]));
    const onDay = (m: Map<string, string>) => [...m].filter(([k]) => parseSlotKey(k)!.dow === 5 && parseSlotKey(k)!.day === day);
    expect(onDay(scale).map(([k]) => k).sort()).toEqual(onDay(normal).map(([k]) => k).sort());
    expect(onDay(scale).every(([, v]) => v === "")).toBe(true);
    // Nas outras sextas o fixo continua.
    for (const other of monthDays("2026-10", 5).filter((d) => d !== day)) expect(scale.get(slotKey({ dow: 5, si: 3, ri: 2, day: other, pos: 0 }))).toBe(`w:${workers[0].id}`);
    expect(findConflicts(scale)).toEqual([]);
  });
});
