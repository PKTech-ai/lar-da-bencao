"use client";

import Link from "next/link";
import { useMobileDay } from "@/components/mobile-day-columns";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DAY_HOURS, DAY_NAME, DOW_ORDER, FREE_THEME, MED_SHEET_NAME, RECESS_KINDS, RECESS_KIND_KEYS, TEMPLATES, THEME_MAX, authorizedWeeks, availabilityIndex, canAddExtra, findConflicts, medSheetBlocks, medSheetWeeks, monthDays, pairedMeetingLabel, shortDate, weekStart, isWeeklyMed, parseSlotKey, medRuleDay,
  medWeekMessage, acceptsTypedStudy, recessKinds, recessSet, roleOf, rowOrder, slotAvailability, slotKey, typedStudyNoun, typedThemeText, typedThemeValue,
  type Availability, type Conflict, type MedAuthorization, type MedBooking, type RecessDay, type RecessKind, type ScaleSpeaker, type ScaleStatus, type ScaleStudy, type ScaleWorker
} from "@/lib/doutrina-scale";
import { CultoSheetBlock, type SheetCulto } from "./culto-block";

type Payload = {
  month: { id: string; status: ScaleStatus; statusLabel: string; reviewed: boolean; version: number } | null;
  assignments: Record<string, string>;
  edited: string[];
  extras: string[];
  review: { conflicts: Conflict[]; invalid: { key: string; message: string }[] } | null;
  options: { workers: ScaleWorker[]; speakers: ScaleSpeaker[]; studies: ScaleStudy[] };
  canEdit: boolean;
  fixed: { id: string; key: string; worker_id: string; worker_name: string; section_name: string; role_label: string }[];
  /** Escalados na Mediúnica de quarta e sexta dos meses vizinhos nas semanas que viram o mês. */
  outside: MedBooking[];
  /** Autorizações da Doutrina para a Mediúnica de quarta e sexta na mesma semana. */
  authorizations: MedAuthorization[];
  /** A pessoa logada pode autorizar (coordenação da Doutrina ou Administrador). */
  canAuthorize: boolean;
  /** Dias sem escala do mês (recesso ou evento da casa). */
  recess: RecessDay[];
  /** Culto no Lar do mês (penúltimo sábado), mostrado na folha de sábado. */
  culto: SheetCulto;
};

/**
 * `group`: título do bloco na lista (optgroup), na ordem em que aparece.
 * `name` e `reference`: estudo sem a referência e a referência da Biblioteca (mostrada abaixo do estudo escolhido).
 * `disabled`: aviso na lista, que não pode ser escolhido.
 */
type Choice = {
  value: string; label: string; tone?: Availability["color"]; availability?: Availability; group?: string; name?: string; reference?: string; disabled?: boolean;
};

/** Opção da lista do tema da palestra (do estudo de obra ou do roteiro do MEP) que abre a caixa para digitar (não é gravada). */
const TYPE_THEME = "__digitar__";
const PALESTRA_GROUP = "Temas de palestra";
const ESE_GROUP = "O Evangelho Segundo o Espiritismo — roteiros";
const LE_GROUP = "O Livro dos Espíritos";
const OBRA_GROUP = "Outros estudos de obra";
const MEP_GROUP = "MEP — Mediunidade: estudo e prática";
const MEP_OTHER_GROUP = "Outros roteiros do MEP";
/** Ordem da Biblioteca: pelo número do código (LE 2 antes de LE 10) e depois pelo título. */
const byCode = (a: ScaleStudy, b: ScaleStudy) => a.code.localeCompare(b.code, "pt-BR", { numeric: true }) || a.title.localeCompare(b.title, "pt-BR");
const studyName = (s: ScaleStudy) => `${s.code ? `${s.code} — ` : ""}${s.title}`;
/** Como na Biblioteca de Estudos: código, título e referência (ex.: "ROT. 045 — Perdoai… · ESE Cap. X — itens 1 a 4"). */
const studyLabel = (s: ScaleStudy) => `${studyName(s)}${s.reference ? ` · ${s.reference}` : ""}`;
const sameText = (a: string, b: string) => a.localeCompare(b, "pt-BR", { sensitivity: "base" }) === 0;

/** Opções da lista, com os blocos (optgroup) na ordem em que aparecem. */
function renderChoices(choices: Choice[], current: string) {
  const option = (o: Choice) => (
    <option key={o.value} value={o.value} disabled={o.disabled} className={o.tone && o.value !== current ? `opt-${o.tone}` : undefined}>{o.label}</option>
  );
  const out: ReactNode[] = [];
  for (let i = 0; i < choices.length;) {
    const group = choices[i].group;
    if (!group) { out.push(option(choices[i])); i += 1; continue; }
    const items: Choice[] = [];
    while (i < choices.length && choices[i].group === group) items.push(choices[i++]);
    out.push(<optgroup key={group} label={group}>{items.map(option)}</optgroup>);
  }
  return out;
}

const ICON: Record<Availability["color"], string> = { green: "🟢", blue: "🔵", red: "🔴" };
const fmtDate = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;

const currentMonth = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date()).slice(0, 7);

/** Data da reunião (quarta ou sexta) que vem primeiro num conflito da semana, para a mensagem da regra. */
function firstMedDate(conflict: Conflict, ym: string) {
  const dates = [...conflict.keys.flatMap((k) => { const s = parseSlotKey(k); return s ? [`${ym}-${String(s.day).padStart(2, "0")}`] : []; }), ...(conflict.outsideDates ?? [])];
  return dates.sort()[0] ?? `${ym}-01`;
}

function describeSlot(key: string, ym: string) {
  const slot = parseSlotKey(key);
  if (!slot) return key;
  const role = roleOf(slot);
  return `${String(slot.day).padStart(2, "0")}/${ym.slice(5)} · ${DAY_NAME[slot.dow]} · ${role.section.n} → ${role.label}${slot.pos ? ` ${slot.pos + 1}` : ""}`;
}

/** "15/01 · SEXTA · PASSIT." para o aviso pequeno embaixo do nome. */
function shortSlot(key: string, ym: string) {
  const slot = parseSlotKey(key);
  if (!slot) return key;
  const role = roleOf(slot);
  return `${String(slot.day).padStart(2, "0")}/${ym.slice(5)} · ${DAY_NAME[slot.dow].replace("-FEIRA", "")} · ${role.section.n} ${role.label}`;
}

export function ScalesClient() {
  const [ym, setYm] = useState(currentMonth);
  /** Folha aberta: um dia da semana ou a folha única da Mediúnica (segunda, quarta e sexta). */
  const [sheet, setSheet] = useState<number | "med">(3);
  /** Autorização da Doutrina em andamento: posição, pessoa e motivo. */
  const [authorizing, setAuthorizing] = useState<{ key: string; value: string; message: string; reason: string } | null>(null);
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  /** Tema da palestra sendo digitado (posição e texto). */
  const [typing, setTyping] = useState<{ key: string; text: string } | null>(null);
  /** Quadro dos trabalhadores fixos aberto ou recolhido (começa recolhido; lembra a escolha neste aparelho). */
  const [fixedOpen, setFixedOpen] = useState(false);
  useEffect(() => {
    try { if (localStorage.getItem("escala-fixos-aberto") === "1") setFixedOpen(true); } catch { /* sem armazenamento */ }
  }, []);
  function toggleFixed() {
    setFixedOpen((open) => {
      try { localStorage.setItem("escala-fixos-aberto", open ? "0" : "1"); } catch { /* sem armazenamento */ }
      return !open;
    });
  }

  // Só a leitura mais recente vale: uma resposta antiga que chega depois não sobrescreve a nova.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const response = await fetch(`/api/doutrina/scale?month=${ym}`, { cache: "no-store" });
    const body = await response.json();
    if (seq !== loadSeq.current) return;
    if (!response.ok) throw new Error(body.error);
    setData(body);
  }, [ym]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  // Volta para a tela: recalcula a disponibilidade com o que outra pessoa mudou nas escalas (inclusive meses vizinhos).
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") void load().catch(() => undefined); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [load]);

  async function call(method: string, payload: object, success?: (body: Record<string, unknown>) => string, url = "/api/doutrina/scale") {
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ month: ym, ...payload }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      if (success) setMessage(success(body));
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Falha na operação.");
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  const active = data?.month && data.month.status !== "deleted" ? data.month : null;
  const version = active?.version;

  function operate(action: "generate" | "regenerate" | "delete" | "check" | "approve" | "publish") {
    if (action === "regenerate" && !window.confirm("Gerar a escala novamente? Todas as posições do mês serão substituídas, inclusive as alterações manuais. Os trabalhadores fixos 📌 são mantidos.")) return;
    if (action === "delete" && !window.confirm("Excluir a escala do mês? Frequências continuam registradas.")) return;
    void call("POST", { action, version }, (body) => {
      if (action === "generate" || action === "regenerate") {
        const skipped = (body.skipped as string[] | undefined) ?? [];
        return `Escala gerada: ${body.added} posição(ões), ${body.missing} vaga(s) pendente(s), ${body.fixed ?? 0} fixo(s) mantido(s).`
          + (Number(body.recess) ? ` ${body.recess} dia(s) de recesso ou evento ficaram sem ninguém escalado.` : "")
          + (skipped.length ? ` Fixos que não valem mais (afastados ou sem a função/dia na ficha): ${skipped.join("; ")}.` : " Confira funções e trabalhadores.");
      }
      if (action === "delete") return `Escala excluída (${body.removed} posição(ões)).`;
      if (action === "publish") return "Escala publicada.";
      const review = body.review as Payload["review"];
      const issues = (review?.conflicts.length ?? 0) + (review?.invalid.length ?? 0);
      if (action === "approve") return issues ? `Escala aprovada com ${issues} pendência(s), mostrada(s) em vermelho.` : "Escala aprovada.";
      return issues ? `Conferência concluída: ${issues} pendência(s), mostrada(s) em vermelho.` : "Escala conferida sem conflitos.";
    });
  }

  /** Posição para onde o clique num conflito leva, assim que ela aparecer na tela. */
  const [jump, setJump] = useState<{ key: string } | { date: string; value: string } | null>(null);
  useEffect(() => {
    if (!jump || !data) return;
    const selects = [...document.querySelectorAll<HTMLSelectElement>(".scale-sheet select[data-slot]")];
    const found = "key" in jump ? selects.find((s) => s.dataset.slot === jump.key)
      : selects.find((s) => s.dataset.date === jump.date && s.value === jump.value && s.classList.contains("slot-duplicate"));
    if (!found) return;
    found.scrollIntoView({ block: "center", inline: "center" });
    found.focus({ preventScroll: true });
    found.classList.add("slot-jump");
    const timer = setTimeout(() => found.classList.remove("slot-jump"), 2500);
    return () => { clearTimeout(timer); found.classList.remove("slot-jump"); };
  }, [jump, data, sheet, ym]);

  const byKey = useMemo(() => new Map(Object.entries(data?.assignments ?? {})), [data]);
  const edited = useMemo(() => new Set(data?.edited ?? []), [data]);
  const extras = useMemo(() => new Set(data?.extras ?? []), [data]);
  const conflictKeys = useMemo(() => new Set((data?.review?.invalid ?? []).map((i) => i.key)), [data]);
  const context = useMemo(() => ({ assignments: byKey, outside: data?.outside ?? [], authorized: authorizedWeeks(data?.authorizations ?? []) }), [byKey, data]);
  // Conflitos na hora, sem esperar a conferência: ficam em vermelho em todos os lugares em que a pessoa está.
  const conflicts = useMemo(() => findConflicts(byKey, ym, context.outside, context.authorized), [byKey, ym, context]);
  const conflictByKey = useMemo(() => {
    const map = new Map<string, Conflict[]>();
    for (const c of conflicts) for (const k of c.keys) map.set(k, [...(map.get(k) ?? []), c]);
    return map;
  }, [conflicts]);
  const index = useMemo(() => availabilityIndex(ym, context), [ym, context]);
  const workerName = useMemo(() => new Map((data?.options.workers ?? []).map((w) => [w.id, w.name])), [data]);
  const fixedByKey = useMemo(() => new Map((data?.fixed ?? []).map((f) => [f.key, f])), [data]);
  const recess = useMemo(() => recessSet(ym, data?.recess ?? []), [ym, data]);
  const recessKind = useMemo(() => recessKinds(ym, data?.recess ?? []), [ym, data]);
  // Fixos marcados depois da última geração ainda não aparecem em todas as semanas do mês.
  const fixedPending = useMemo(() => (data?.fixed ?? []).filter((f) => {
    const [fdow, fsi, fri, fpos] = f.key.split("|").map(Number);
    return monthDays(ym, fdow).some((day) => {
      if (recess.has(day)) return false;
      const value = byKey.get(slotKey({ dow: fdow, si: fsi, ri: fri, day, pos: fpos }));
      return value !== undefined && value !== `w:${f.worker_id}`;
    });
  }).length, [data, byKey, ym, recess]);

  /** Dia sem escala: recesso ou evento da casa. Ninguém é escalado na data (o dia inteiro, todas as atividades). */
  function setDayKind(day: number, kind: RecessKind | null) {
    const shown = `${String(day).padStart(2, "0")}/${ym.slice(5)}`;
    if (kind && !recess.has(day)) {
      const people = [...byKey].filter(([k, v]) => { const s = parseSlotKey(k); return s?.day === day && s.dow === sheet && /^[ws]:/.test(v); }).length;
      if (people && !window.confirm(`Marcar ${shown} como ${RECESS_KINDS[kind].option}? Nesse dia ninguém é escalado: ${people} pessoa(s) escalada(s) sairão da escala.`)) return;
    }
    void call("PUT", { date: `${ym}-${String(day).padStart(2, "0")}`, kind }, (body) => kind
      ? `${shown} marcado como ${RECESS_KINDS[kind].option}: ninguém é escalado nesse dia.${Number(body.cleared) ? ` ${body.cleared} pessoa(s) saíram da escala do dia.` : ""}`
      : `${shown} voltou para a escala normal.${active ? " Preencha as posições do dia ou use “Gerar novamente”." : ""}`, "/api/doutrina/scale/recess");
  }

  function togglePin(patternKey: string, current: string) {
    const pinned = fixedByKey.get(patternKey);
    if (pinned) {
      void call("DELETE", { key: patternKey }, () => `${pinned.worker_name} deixou de ser fixo. Na próxima geração a vaga volta para a regra normal.`, "/api/doutrina/scale/fixed");
      return;
    }
    const name = workerName.get(current.slice(2)) ?? "Trabalhador";
    void call("POST", { key: patternKey, worker_id: current.slice(2) }, (body) => {
      const days = (list: unknown) => ((list as number[] | undefined) ?? []).map((d) => String(d).padStart(2, "0")).join(", ");
      const skipped = days(body.busyDays);
      const moved = days(body.movedDays);
      const recessed = days(body.recessDays);
      const replaced = ((body.replaced as string[] | undefined) ?? []).join(", ");
      return `${name} agora é fixo 📌 nesta função e já foi colocado em todas as semanas do mês.`
        + (replaced ? ` O fixo antigo em ${replaced}, que não estava valendo, foi retirado.` : "")
        + (moved ? ` No(s) dia(s) ${moved} saiu da outra atividade em que estava: escolha quem fica no lugar.` : "")
        + (skipped ? ` Fora do(s) dia(s) ${skipped}: indisponível na ficha.` : "")
        + (recessed ? ` Fora do(s) dia(s) ${recessed}: recesso ou evento.` : "");
    }, "/api/doutrina/scale/fixed");
  }

  /**
   * Opções da posição. Trabalhadores com 🟢 disponível, 🔴 em conflito (outra função na data ou a outra
   * Mediúnica da semana) e 🔵 só informação (está na Mediúnica da semana). Todos podem ser escolhidos. Quem está na posição
   * aparece só com o nome (o ícone só quando há algo a notar), para a folha continuar limpa.
   */
  function options(key: string, current: string): Choice[] {
    if (!data) return [];
    const slot = parseSlotKey(key)!;
    const { section, type } = roleOf(slot);
    const list: Choice[] = [];
    const worker = (w: ScaleWorker, suffix = ""): Choice => {
      const value = `w:${w.id}`;
      const availability = slotAvailability(ym, slot, w.id, context, index);
      const flag = value === current ? (availability.color === "green" ? "" : `${ICON[availability.color]} `) : `${ICON[availability.color]} `;
      const note = value !== current && availability.note ? ` — ${availability.note}` : "";
      return { value, label: `${flag}${w.name}${suffix}${note}`, tone: availability.color, availability };
    };
    if (type === "STUDY") {
      const studies = (fits: (s: ScaleStudy) => boolean, group?: string, sort?: typeof byCode): Choice[] => {
        const found = data.options.studies.filter(fits);
        return (sort ? found.sort(sort) : found)
          .map((s) => ({ value: `t:${s.id}`, label: studyLabel(s), name: studyName(s), reference: s.reference || undefined, group }));
      };
      if (!acceptsTypedStudy(section)) return studies((s) => s.type === section.s);
      const typed = typedThemeText(current);
      if (section.s === "PALESTRA") {
        // Palestra pública: tema livre, tema digitado (ou buscado pelo título), temas de palestra e roteiros do ESE.
        list.push({ value: FREE_THEME, label: "TEMA LIVRE" });
        if (typed !== null) list.push({ value: current, label: `✎ ${typed}` });
        list.push({ value: TYPE_THEME, label: "✎ Digitar ou buscar o tema…" });
        return [...list, ...studies((s) => s.type === "PALESTRA", PALESTRA_GROUP), ...studies((s) => s.type === "ESE", ESE_GROUP)];
      }
      if (typed !== null) list.push({ value: current, label: `✎ ${typed}` });
      if (section.s === "MEP") {
        // Estudo do MEP (quinta): roteiro digitado (ou buscado pelo título), estudos da pasta MEP e outros roteiros do tipo MEP.
        list.push({ value: TYPE_THEME, label: "✎ Digitar ou buscar o roteiro…" });
        const folder = studies((s) => Boolean(s.mep), MEP_GROUP, byCode);
        return [
          ...list,
          ...(folder.length ? folder : [{ value: "__mep_vazia__", label: "A pasta MEP da Biblioteca de Estudos ainda não tem estudos", group: MEP_GROUP, disabled: true }]),
          ...studies((s) => s.type === "MEP" && !s.mep, MEP_OTHER_GROUP, byCode)
        ];
      }
      // Estudo de obra (sábado): estudo digitado (ou buscado pelo título), estudos da pasta O Livro dos Espíritos e outros estudos de obra.
      list.push({ value: TYPE_THEME, label: "✎ Digitar ou buscar o estudo…" });
      const book = studies((s) => Boolean(s.le), LE_GROUP, byCode);
      return [
        ...list,
        ...(book.length ? book : [{ value: "__le_vazia__", label: "A pasta LE da Biblioteca de Estudos ainda não tem estudos", group: LE_GROUP, disabled: true }]),
        ...studies((s) => s.type === "OBRA" && !s.le, OBRA_GROUP, byCode)
      ];
    }
    if (type === "SPEAKER") {
      data.options.workers.filter((w) => w.functions.includes("Palestrante")).forEach((w) => list.push(worker(w, " (INT.)")));
      data.options.speakers.forEach((s) => list.push({ value: `s:${s.id}`, label: `${s.name} (EXT.)` }));
      return list;
    }
    data.options.workers.filter((w) => w.functions.includes(type) && w.days.includes(slot.dow)).forEach((w) => list.push(worker(w)));
    return list;
  }

  /** Escolha na lista: conflito não impede, só avisa e pinta os dois lugares de vermelho. */
  function choose(key: string, value: string, choices: Choice[]) {
    const picked = choices.find((c) => c.value === value);
    const heads = picked?.availability?.conflict
      ? ` ⚠ Conflito: ${data?.options.workers.find((w) => `w:${w.id}` === value)?.name ?? "esta pessoa"} — ${picked.availability.note} · os dois lugares ficaram em vermelho.`
      : picked?.availability?.color === "blue" ? ` Atenção: ${data?.options.workers.find((w) => `w:${w.id}` === value)?.name ?? "Esta pessoa"} já está escalada nesta semana: ${picked.availability.note}` : "";
    void call("PATCH", { key, value, version, series: extras.has(key) }, (body) => {
      const days = (list: unknown) => ((list as number[] | undefined) ?? []).map((d) => String(d).padStart(2, "0")).join(", ");
      const busy = days(body.busyDays);
      const med = days(body.medDays);
      const recessed = days(body.recessDays);
      const note = (busy ? ` Fora do(s) dia(s) ${busy}: já escalado em outra atividade.` : "")
        + (med ? ` Fora do(s) dia(s) ${med}: já está na outra Mediúnica da semana.` : "")
        + (recessed ? ` Fora do(s) dia(s) ${recessed}: recesso ou evento.` : "") + heads;
      const sequenced = (body.sequenced as number[] | undefined) ?? [];
      if (sequenced.length) return `Escala atualizada. Os dias ${days(sequenced)} receberam os roteiros seguintes, em sequência.${heads}`;
      return Number(body.followed) ? `Adicional repetido em ${body.followed} semana(s) seguinte(s).${note}` : `Escala atualizada.${note}`;
    });
  }

  /**
   * Tema digitado da palestra (estudo digitado do sábado ou roteiro digitado do MEP): o título de um estudo sugerido na lista vira o próprio estudo;
   * na palestra, "tema livre" vira Tema Livre; qualquer outro texto é gravado como digitado.
   */
  function saveTyped(key: string, current: string, choices: Choice[]) {
    const text = (typing?.text ?? "").replace(/\s+/g, " ").trim();
    const section = roleOf(parseSlotKey(key)!).section;
    const palestra = section.s === "PALESTRA";
    const study = choices.find((c) => c.group && !c.disabled && (sameText(c.label, text) || sameText(c.name ?? "", text)));
    const value = study ? study.value : palestra && sameText(text, "Tema Livre") ? FREE_THEME : typedThemeValue(text);
    if (!value) {
      setMessage("");
      setError(palestra ? `Digite o tema com 2 a ${THEME_MAX} letras, ou escolha um roteiro do ESE na lista.`
        : `Digite o ${typedStudyNoun(section).toLowerCase()} com 2 a ${THEME_MAX} letras, ou escolha um estudo da lista.`);
      return;
    }
    setTyping(null);
    if (value !== current) choose(key, value, choices);
  }

  function authorize() {
    if (!authorizing) return;
    const { key, value, reason } = authorizing;
    if (reason.trim().length < 3) return;
    const name = workerName.get(value.slice(2)) ?? "Trabalhador";
    setAuthorizing(null);
    void call("PATCH", { key, value, version, authorize: reason.trim() }, () => `${name}: autorizado pela Doutrina nesta semana. O motivo ficou registrado.`);
  }

  const readOnly = !data?.canEdit || !active || busy;
  const dates = sheet === "med" ? [] : monthDays(ym, sheet);
  // Tabelas da folha. Na folha única da Mediúnica cada coluna é uma semana: segunda, quarta e sexta da mesma semana ficam alinhadas.
  const pad = (n: number) => String(n).padStart(2, "0");
  const blocks = sheet === "med"
    ? medSheetBlocks(ym).map((b) => ({
      dow: b.dow, si: b.si, title: `MEDIÚNICA — ${DAY_NAME[b.dow]} · ${DAY_HOURS[b.dow]}`,
      cols: b.dates.map((d) => ({ key: weekStart(d.date), day: d.day, inMonth: d.inMonth, label: d.inMonth ? pad(d.day) : shortDate(d.date), note: "" }))
    }))
    : TEMPLATES[sheet].map((section, si) => ({
      dow: sheet, si, title: section.n,
      cols: dates.map((day) => ({ key: pad(day), day, inMonth: true, label: pad(day), note: isWeeklyMed({ dow: sheet, si, ri: 0 }) ? pairedMeetingLabel(ym, sheet, day) : "" }))
    }));
  // Celular: uma data por vez (a de hoje ou a última que já passou no mês).
  const todayKey = currentMonth() === ym ? String(Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date()).slice(8))).padStart(2, "0") : "00";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  const mobile = useMobileDay(sheet === "med" ? medSheetWeeks(ym).map((week) => ({ key: week, label: `Semana de ${shortDate(week)}` })) : dates.map((d) => ({ key: String(d).padStart(2, "0"), label: `${String(d).padStart(2, "0")}/${ym.slice(5)}${recessKind.has(d) ? ` · ${RECESS_KINDS[recessKind.get(d)!].short}` : ""}` })), sheet === "med" ? today : todayKey);

  /**
   * Leva até a posição: abre o mês e a folha (fica na folha única da Mediúnica, se já estiver nela), escolhe o dia no
   * celular, rola até a lista e a destaca, pronta para trocar. `date` sem `key`: posição da escala de outro mês.
   */
  function goTo(target: { key: string } | { date: string; workerId: string }) {
    const slot = "key" in target ? parseSlotKey(target.key) : null;
    const date = slot ? `${ym}-${pad(slot.day)}` : "date" in target ? target.date : "";
    if (!date) return;
    const targetDow = slot?.dow ?? new Date(`${date}T12:00:00Z`).getUTCDay();
    const med = sheet === "med" && blocks.some((b) => b.dow === targetDow && (!slot || b.si === slot.si));
    if (!med) setSheet(targetDow);
    if (date.slice(0, 7) !== ym) setYm(date.slice(0, 7));
    setTyping(null);
    setAuthorizing(null);
    mobile.choose(med ? weekStart(date) : date.slice(8, 10));
    setJump("key" in target ? { key: target.key } : { date, value: `w:${target.workerId}` });
  }

  /** Os outros lugares do mesmo conflito, para ir de um ao outro. */
  function otherPlaces(key: string) {
    return (conflictByKey.get(key) ?? []).flatMap((c) => [
      ...c.keys.filter((k) => k !== key).map((k) => ({ id: k, label: shortSlot(k, ym), target: { key: k } })),
      ...(c.outsideDates ?? []).map((d) => ({ id: d, label: `${shortDate(d)} · MEDIÚNICA`, target: { date: d, workerId: c.workerId } }))
    ]);
  }

  return (
    <div className="grid">
      <section className="card no-print">
        <div className="form-row">
          <label>Mês<input type="month" value={ym} onChange={(e) => { if (e.target.value) { setYm(e.target.value); setTyping(null); setAuthorizing(null); } }} /></label>
          <label>Folha
            <select value={sheet} onChange={(e) => { setSheet(e.target.value === "med" ? "med" : Number(e.target.value)); setTyping(null); setAuthorizing(null); }}>
              {DOW_ORDER.map((d) => <option key={d} value={d}>{DAY_NAME[d]}</option>)}
              <option value="med">{MED_SHEET_NAME}</option>
            </select>
          </label>
        </div>
        {data?.canEdit && dates.length ? (
          <fieldset className="recess-days">
            <legend>Dia especial nesta folha (recesso ou evento: ninguém é escalado no dia)</legend>
            {dates.map((day) => (
              <label key={day}>
                {String(day).padStart(2, "0")}/{ym.slice(5)}
                <select value={recessKind.get(day) ?? ""} disabled={busy}
                  onChange={(e) => setDayKind(day, (e.target.value || null) as RecessKind | null)}>
                  <option value="">Escala normal</option>
                  {RECESS_KIND_KEYS.map((k) => <option key={k} value={k}>{RECESS_KINDS[k].option}</option>)}
                </select>
              </label>
            ))}
          </fieldset>
        ) : null}
        <div className="row-actions" style={{ marginTop: 12 }}>
          {data?.canEdit ? <>
            <button className="button primary" disabled={busy} onClick={() => operate(active ? "regenerate" : "generate")}>{active ? "Gerar novamente" : "Gerar escala"}</button>
            {active ? <button className="button danger" disabled={busy} onClick={() => operate("delete")}>Excluir escala do mês</button> : null}
            <button className="button" disabled={readOnly} onClick={() => operate("check")}>Conferir</button>
            <button className="button" disabled={readOnly} onClick={() => operate("approve")}>Aprovar</button>
            <button className="button" disabled={readOnly || active?.status !== "approved"} onClick={() => operate("publish")}>Publicar</button>
          </> : null}
          {active ? <>
            <Link className="button" href={`/sistema/doutrina/escalas/imprimir?month=${ym}&${sheet === "med" ? "folha=mediunica" : `dow=${sheet}`}`}>⎙ Folha</Link>
            {sheet === "med" ? null : <Link className="button" href={`/sistema/doutrina/escalas/imprimir?month=${ym}&folha=mediunica`}>⎙ Mediúnica (seg, qua e sex)</Link>}
            <Link className="button" href={`/sistema/doutrina/escalas/imprimir?month=${ym}`}>⎙ Mês consolidado</Link>
          </> : null}
        </div>
        <p className="small" style={{ marginBottom: 0 }}>
          <strong>Situação:</strong> {data?.month ? data.month.statusLabel : "Sem escala neste mês"}
          {active ? <> · {edited.size} alteração(ões) manual(is) · {active.reviewed ? `${conflicts.length + (data?.review?.invalid.length ?? 0)} pendência(s)` : "Não conferida"}</> : null}
        </p>
      </section>

      {error ? <div className="error" role="alert">{error}</div> : null}
      {message ? <div className="success" role="status">{message}</div> : null}
      {authorizing ? (
        <form className="card no-print" role="group" aria-label="Autorização da Doutrina" onSubmit={(e) => { e.preventDefault(); authorize(); }}>
          <h2>Autorização da Doutrina</h2>
          <p><strong>{workerName.get(authorizing.value.slice(2)) ?? "Trabalhador"}</strong> · {describeSlot(authorizing.key, ym)}</p>
          <p className="small">{authorizing.message}</p>
          <label>Motivo da autorização
            <input autoFocus required minLength={3} maxLength={200} value={authorizing.reason} placeholder="Ex.: falta de passista nesta sexta"
              onChange={(e) => setAuthorizing({ ...authorizing, reason: e.target.value })} />
          </label>
          <div className="row-actions" style={{ marginTop: 12 }}>
            <button type="submit" className="button primary" disabled={busy || authorizing.reason.trim().length < 3}>Autorizar</button>
            <button type="button" className="button" onClick={() => setAuthorizing(null)}>Cancelar</button>
          </div>
        </form>
      ) : null}

      {data && (data.fixed.length || data.canEdit) ? (
        <section className="card no-print fixed-panel">
          <div className="fixed-panel-head">
            <span><strong>📌 Trabalhadores fixos ({data.fixed.length})</strong>
              {fixedPending ? <span className="small"> · {fixedPending} ainda fora desta escala: use “Gerar novamente”</span> : null}</span>
            <button type="button" className="button" aria-expanded={fixedOpen} aria-controls="fixed-panel-body" onClick={toggleFixed}>
              {fixedOpen ? "Recolher ▴" : "Expandir ▾"}
            </button>
          </div>
          {fixedOpen ? <div id="fixed-panel-body">
          <p className="small muted">O fixo fica na mesma função em todas as semanas, em toda escala gerada, até ser desmarcado.
            Para marcar, toque no 📍 ao lado do nome na folha do dia.</p>
          {data.fixed.length ? (
            <ul className="fixed-list">
              {data.fixed.map((f) => (
                <li key={f.id}>
                  <span><strong>{f.worker_name}</strong><br /><span className="small muted">{DAY_NAME[Number(f.key.split("|")[0])]} · {f.section_name} → {f.role_label}</span></span>
                  {data.canEdit ? <button className="button" disabled={busy} onClick={() => togglePin(f.key, "")}>Desmarcar</button> : null}
                </li>
              ))}
            </ul>
          ) : <p className="small">Nenhum trabalhador fixo.</p>}
          </div> : null}
        </section>
      ) : null}

      {active && data && (conflicts.length || data.review?.invalid.length) ? (
        <section className="card no-print">
          <h2 style={{ color: "var(--danger)" }}>Conflitos na escala ({conflicts.length + (data.review?.invalid.length ?? 0)})</h2>
          <p className="small muted">Toque no lugar para ir até lá e trocar. O conflito não impede aprovar nem publicar.</p>
          <div className="history-list">
            {conflicts.map((c) => (
              <article key={c.id}>
                {c.type === "med_week" ? <>
                  <strong>{workerName.get(c.workerId) ?? "Trabalhador"} — Mediúnica na quarta e na sexta da mesma semana</strong>
                  <p className="small">{medWeekMessage(firstMedDate(c, ym))} </p>
                </> : <>
                  <strong>{workerName.get(c.workerId) ?? "Trabalhador"} — Duplicidade no mesmo dia</strong>
                  <p className="small">Aparece em mais de uma atividade no mesmo dia e horário.</p>
                </>}
                <div className="row-actions" style={{ marginTop: 8 }}>
                {c.keys.map((k) => <button key={k} type="button" className="button conflict-link" onClick={() => goTo({ key: k })}>➜ {describeSlot(k, ym)}</button>)}
                {(c.outsideDates ?? []).map((d) => <button key={d} type="button" className="button conflict-link" onClick={() => goTo({ date: d, workerId: c.workerId })}>➜ {fmtDate(d)} · {DAY_NAME[new Date(`${d}T12:00:00Z`).getUTCDay()]} · MEDIÚNICA (escala de outro mês)</button>)}
                {c.type === "med_week" && data.canAuthorize ? <button type="button" className="button" disabled={readOnly}
                  onClick={() => setAuthorizing({ key: c.keys[c.keys.length - 1], value: `w:${c.workerId}`, message: medWeekMessage(firstMedDate(c, ym)), reason: "" })}>Autorizar (tira o vermelho)</button> : null}
                </div>
              </article>
            ))}
            {(data.review?.invalid ?? []).map((i) => (
              <article key={i.key}><button type="button" className="button conflict-link" onClick={() => goTo({ key: i.key })}>➜ {describeSlot(i.key, ym)}</button><p className="small">{i.message}</p></article>
            ))}
          </div>
        </section>
      ) : null}

      {active && data?.authorizations.length ? (
        <section className="card no-print">
          <strong>Autorizados pela Doutrina na quarta e na sexta da mesma semana ({data.authorizations.length})</strong>
          <ul className="fixed-list">
            {data.authorizations.map((a) => (
              <li key={`${a.worker_id}|${a.week}`}>
                <span><strong>{workerName.get(a.worker_id) ?? "Trabalhador"}</strong> · semana de {fmtDate(a.week)}<br />
                  <span className="small muted">Motivo: {a.reason} · autorizado por {a.authorized_by}</span></span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {active ? (
        <section className={`card scale-sheet ${mobile.scope}`}>
          {mobile.picker}
          {data?.canEdit ? (
            <p className="small muted no-print scale-legend">
              {sheet === "med" || medRuleDay(sheet)
                ? "Ao escolher: 🟢 disponível · 🔴 conflito: já está em outra função nesta data ou na outra Mediúnica (quarta/sexta) desta semana · 🔵 só informação: está na Mediúnica desta semana. Dá para escolher qualquer um; o conflito fica em vermelho nos dois lugares"
                : "Ao escolher: 🟢 disponível · 🔴 conflito: já está em outra função nesta data (dá para escolher, e fica em vermelho nos dois lugares). A regra da Mediúnica vale só entre quarta e sexta: neste dia, a pessoa é escalada conforme o dia disponível na ficha."}
              {sheet === "med" ? ". Cada coluna é uma semana." : ""}
            </p>
          ) : null}
          <div className="sheet-title">CENTRO ESPÍRITA FILANTRÓPICO LAR DA BÊNÇÃO</div>
          <div className="sheet-sub">ESCALA DE TRABALHADORES — {sheet === "med" ? MED_SHEET_NAME : DAY_NAME[sheet]} — {ym.split("-").reverse().join("/")}{sheet === "med" ? "" : ` · HORÁRIO: ${DAY_HOURS[sheet]}`}</div>
          {typing ? (
            /* Sugestões da caixa do texto digitado: ao digitar parte do título ou o número, aparecem os estudos da mesma lista. */
            <datalist id="estudos-digitados">
              {roleOf(parseSlotKey(typing.key)!).section.s === "PALESTRA" ? <option value="Tema Livre" /> : null}
              {options(typing.key, byKey.get(typing.key) ?? "").filter((c) => c.group && !c.disabled).map((c) => <option key={c.value} value={c.label} />)}
            </datalist>
          ) : null}
          {blocks.map(({ dow, si, title, cols }) => { const section = TEMPLATES[dow][si]; return (
            <div key={`${dow}|${si}`}>
              <h3>{title}</h3>
              <div className="table-wrap">
                <table data-grid="" className={sheet === "med" ? "med-week-grid" : undefined}>
                  <thead><tr><th>DIAS</th>{cols.map((c) => <th key={c.key} data-day={c.key}>{c.label}{c.note ? <div className="slot-reference" style={{ margin: 0, fontWeight: 400 }}>{c.note}</div> : null}</th>)}</tr></thead>
                  <tbody>
                    {rowOrder(section).map((ri, shown) => { const [label] = section.r[ri]; return (
                      <tr key={label + ri}>
                        <td>{label}</td>
                        {cols.map(({ key: col, day, inMonth, label: shownDate }) => {
                          if (!inMonth) return shown ? null : <td key={col} data-day={col} rowSpan={section.r.length} className="muted small">{shownDate}: na escala do outro mês</td>;
                          const closed = recessKind.get(day);
                          if (closed) {
                            return shown ? null : <td key={col} data-day={col} rowSpan={section.r.length} className="recess-cell">{RECESS_KINDS[closed].sheet}</td>;
                          }
                          const prefix = `${dow}|${si}|${ri}|${day}|`;
                          const keys = [...byKey.keys()].filter((k) => k.startsWith(prefix)).sort((a, b) => Number(a.split("|")[4]) - Number(b.split("|")[4]));
                          return (
                            <td key={col} data-day={col}>
                              {keys.map((key) => {
                                const current = byKey.get(key) ?? "";
                                const patternKey = `${dow}|${si}|${ri}|${key.split("|")[4]}`;
                                const pinned = fixedByKey.get(patternKey);
                                const pinOk = pinned && current === `w:${pinned.worker_id}`;
                                const choices = options(key, current);
                                const occupant = current.startsWith("w:") ? choices.find((c) => c.value === current)?.availability : undefined;
                                const clash = conflictByKey.has(key);
                                const cls = [edited.has(key) ? "slot-edited" : "", clash ? "slot-duplicate" : "", conflictKeys.has(key) ? "slot-conflict" : "",
                                  pinOk && !clash ? "slot-fixed" : ""].join(" ");
                                const canPin = Boolean(data?.canEdit) && !busy && roleOf({ dow, si, ri }).type !== "STUDY" && Boolean(pinned || current.startsWith("w:"));
                                const pin = canPin ? (
                                  <button type="button" className={`pin-button${pinned ? " is-pinned" : ""}`} onClick={() => togglePin(patternKey, current)}
                                    title={pinned ? `${pinned.worker_name} é fixo — tocar para desmarcar` : `Fixar ${workerName.get(current.slice(2)) ?? ""} nesta função toda semana`}
                                    aria-label={pinned ? `Desmarcar ${pinned.worker_name} como fixo` : `Marcar ${workerName.get(current.slice(2)) ?? ""} como fixo`}>
                                    {pinned ? "📌" : "📍"}
                                  </button>
                                ) : pinned ? <span className="pin-button is-pinned" title={`${pinned.worker_name} é fixo`}>📌</span> : null;
                                if (typing?.key === key && !readOnly) {
                                  const typedSection = roleOf({ dow, si, ri }).section;
                                  const palestra = typedSection.s === "PALESTRA";
                                  const noun = typedStudyNoun(typedSection);
                                  return (
                                    <form className="slot-with-pin theme-typing" key={key} onSubmit={(e) => { e.preventDefault(); saveTyped(key, current, choices); }}>
                                      <input autoFocus list="estudos-digitados" value={typing.text} maxLength={THEME_MAX} enterKeyHint="done"
                                        placeholder={palestra ? "Digite o tema ou busque o roteiro" : `Digite o ${noun.toLowerCase()} ou busque na lista`}
                                        aria-label={`${noun} digitado — ${describeSlot(key, ym)}`}
                                        onChange={(e) => setTyping({ key, text: e.target.value })}
                                        onKeyDown={(e) => { if (e.key === "Escape") setTyping(null); }} />
                                      <button type="submit" className="button primary" title={`Gravar o ${noun.toLowerCase()}`}>OK</button>
                                      <button type="button" className="slot-remove" title="Cancelar" aria-label={`Cancelar o ${noun.toLowerCase()} digitado`}
                                        onClick={() => setTyping(null)}>×</button>
                                    </form>
                                  );
                                }
                                const select = (
                                  <select key={key} aria-label={describeSlot(key, ym)} className={cls} value={current} disabled={readOnly} data-slot={key} data-date={`${ym}-${pad(day)}`}
                                    title={occupant && occupant.color !== "green" ? occupant.message
                                      : roleOf({ dow, si, ri }).type === "STUDY" ? choices.find((c) => c.value === current)?.label : undefined}
                                    onChange={(e) => {
                                      if (e.target.value === TYPE_THEME) setTyping({ key, text: typedThemeText(current) ?? "" });
                                      else choose(key, e.target.value, choices);
                                    }}>
                                    <option value="">— selecionar —</option>
                                    {renderChoices(choices, current)}
                                  </select>
                                );
                                const remove = readOnly ? null : extras.has(key) ? (
                                  <button type="button" className="slot-remove" title="Remover esta posição adicional" aria-label={`Remover posição adicional — ${describeSlot(key, ym)}`}
                                    onClick={() => void call("PUT", { op: "remove", key, version }, () => "Posição adicional removida.")}>×</button>
                                ) : current ? (
                                  <button type="button" className="slot-remove" title="Tirar desta posição" aria-label={`Tirar da escala — ${describeSlot(key, ym)}`}
                                    onClick={() => void call("PATCH", { key, value: "", version }, () => "Posição liberada.")}>×</button>
                                ) : null;
                                // Estudo escolhido: a referência da Biblioteca aparece logo abaixo (ex.: ESE Cap. X — itens 1 a 4).
                                const reference = choices.find((c) => c.value === current)?.reference;
                                if (clash) return (
                                  <div key={key}>
                                    <div className="slot-with-pin">{select}{pin}{remove}</div>
                                    {otherPlaces(key).map((o) => (
                                      <button key={o.id} type="button" className="slot-clash no-print" onClick={() => goTo(o.target)}>⚠ também em {o.label} ➜</button>
                                    ))}
                                  </div>
                                );
                                if (!reference) return <div className="slot-with-pin" key={key}>{select}{pin}{remove}</div>;
                                return (
                                  <div key={key}>
                                    <div className="slot-with-pin">{select}{pin}{remove}</div>
                                    <div className="slot-reference">{reference}</div>
                                  </div>
                                );
                              })}
                              {!readOnly && canAddExtra({ dow, si, ri }) && keys.length ? (
                                <button className="link-button" onClick={() => void call("PUT", { op: "add", key: slotKey({ dow, si, ri, day, pos: 0 }).slice(0, -2), version })}>+ adicional</button>
                              ) : null}
                            </td>
                          );
                        })}
                      </tr>
                    ); })}
                  </tbody>
                </table>
              </div>
            </div>
          ); })}
          {sheet === 6 && data?.culto ? (
            <CultoSheetBlock culto={data.culto} workers={data.options.workers} onSaved={() => load().catch((e) => setError(e.message))} />
          ) : null}
        </section>
      ) : data ? (
        <div className="notice">{data.month?.status === "deleted" ? "Escala excluída deste mês. Use “Gerar escala” para criar novamente." : "Nenhuma escala gerada neste mês."}</div>
      ) : null}
    </div>
  );
}
