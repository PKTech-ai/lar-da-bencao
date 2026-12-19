"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMobileDay } from "@/components/mobile-day-columns";
import { ATTENDANCE_CONFIG, ATTENDANCE_DOWS, attendanceRows, countsInTotal, type AttendanceValue } from "@/lib/doutrina-attendance";
import { DAY_HOURS, monthDays } from "@/lib/doutrina-scale";

type Stats = { perDay: Record<string, number>; encounters: number; total: number; average: number; max: { date: string; total: number } | null };
type MonthBody = { values: AttendanceValue[]; stats: Stats; canEdit?: boolean; error?: string };

const ENDPOINT = "/api/doutrina/attendance";
/** Espera depois do último número digitado antes de salvar sozinho: junta vários números num só registro do Dedo-duro. */
const AUTOSAVE_MS = 1500;

const currentMonth = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date()).slice(0, 7);
const br = (date: string) => date.slice(5).split("-").reverse().join("/");
const savedText = (saved: Map<string, number>, key: string) => (saved.has(key) ? String(saved.get(key)) : "");
const toSaved = (values: AttendanceValue[]) => new Map(values.map((v) => [`${v.date}|${v.row_id}`, v.value]));
/** Células digitadas que ainda diferem do que está no banco. */
const pendingOf = (draft: Map<string, string>, saved: Map<string, number>) => [...draft].filter(([key, value]) => value !== savedText(saved, key));
const toEntries = (pending: [string, string][]) => pending.map(([key, value]) => {
  const [date, row_id] = key.split("|");
  return { date, row_id, value: value === "" ? null : Math.min(100000, Math.max(0, Math.trunc(Number(value)))) };
});
const putRequest = (month: string, pending: [string, string][], keepalive = false) => fetch(ENDPOINT, {
  method: "PUT", keepalive, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ month, entries: toEntries(pending) })
});

export function DoctrineAttendanceClient() {
  const [ym, setYm] = useState(currentMonth);
  const [saved, setSaved] = useState<Map<string, number>>(new Map());
  const [draft, setDraft] = useState<Map<string, string>>(new Map());
  const [stats, setStats] = useState<Stats | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState("");

  // Cópia imediata do que está na tela, para o salvamento automático (que roda fora da renderização).
  const live = useRef({ ym, draft, saved });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Um salvamento por vez: o seguinte espera o anterior terminar. */
  const queue = useRef<Promise<boolean>>(Promise.resolve(true));

  const putDraft = useCallback((next: Map<string, string>) => { live.current.draft = next; setDraft(next); }, []);
  const putSaved = useCallback((next: Map<string, number>) => { live.current.saved = next; setSaved(next); }, []);

  useEffect(() => {
    let active = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    fetch(`${ENDPOINT}?month=${ym}`, { cache: "no-store" })
      .then(async (response) => {
        const body = (await response.json()) as MonthBody;
        if (!response.ok) throw new Error(body.error);
        if (!active) return;
        putSaved(toSaved(body.values));
        putDraft(new Map());
        setStats(body.stats);
        setCanEdit(Boolean(body.canEdit));
      })
      .catch((caught: Error) => { if (active) setError(caught.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [ym, putSaved, putDraft]);

  const runSave = useCallback(async (): Promise<boolean> => {
    const month = live.current.ym;
    const pending = pendingOf(live.current.draft, live.current.saved);
    if (!pending.length) return true;
    setSaving(true);
    try {
      const response = await putRequest(month, pending);
      const body = (await response.json().catch(() => ({}))) as Partial<MonthBody>;
      if (!response.ok || !body.values || !body.stats) throw new Error(body.error || "Não foi possível salvar a frequência.");
      if (live.current.ym !== month) return true;
      putSaved(toSaved(body.values));
      setStats(body.stats);
      // Sai do rascunho só o que foi enviado e não mudou de novo enquanto salvava.
      const next = new Map(live.current.draft);
      for (const [key, value] of pending) if (next.get(key) === value) next.delete(key);
      putDraft(next);
      setError("");
      setSavedAt(new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }));
      return true;
    } catch (caught) {
      setError(`${caught instanceof Error ? caught.message : "Falha ao salvar."} Os números continuam na tela: clique em "Salvar agora" para tentar de novo.`);
      return false;
    } finally {
      setSaving(false);
    }
  }, [putDraft, putSaved]);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    queue.current = queue.current.then(runSave, runSave);
    return queue.current;
  }, [runSave]);

  function change(key: string, input: HTMLInputElement) {
    if (input.validity.badInput) return;
    putDraft(new Map(live.current.draft).set(key, input.value));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), AUTOSAVE_MS);
  }

  async function changeMonth(value: string) {
    if (!value || value === live.current.ym) return;
    if (saving || pendingOf(live.current.draft, live.current.saved).length) {
      const ok = await flush();
      if (!ok && !window.confirm("Os números deste mês não foram salvos. Trocar de mês e descartar?")) return;
    }
    live.current.ym = value;
    setYm(value);
  }

  // Ao sair da tela (outro menu, fechar a aba) com número ainda não enviado, envia na hora.
  useEffect(() => {
    const ref = live.current;
    const pendingTimer = timer;
    const sendNow = () => {
      const pending = pendingOf(ref.draft, ref.saved);
      if (!pending.length) return;
      clearTimeout(pendingTimer.current);
      void putRequest(ref.ym, pending, true).catch(() => undefined);
    };
    window.addEventListener("pagehide", sendNow);
    return () => { window.removeEventListener("pagehide", sendNow); sendNow(); };
  }, []);

  const dirty = useMemo(() => pendingOf(draft, saved), [draft, saved]);
  const unsaved = saving || dirty.length > 0;
  // Avisa antes de fechar ou recarregar a página com número ainda não gravado.
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  const cell = (key: string) => draft.get(key) ?? savedText(saved, key);
  const dayTotal = useCallback((date: string, dow: number) => attendanceRows(date.slice(0, 7), dow).reduce((sum, row) => {
    if (!("id" in row) || !countsInTotal(date, row.id)) return sum;
    const key = `${date}|${row.id}`;
    return sum + (Number(draft.get(key) ?? savedText(saved, key)) || 0);
  }, 0), [draft, saved]);

  const status = saving ? "Salvando…" : error ? "" : dirty.length ? "Salvando em instantes…" : savedAt ? `Salvo às ${savedAt}` : "Salva sozinho ao digitar";

  return (
    <div className="grid">
      <section className="card no-print">
        <div className="toolbar">
          <label>Mês<input type="month" value={ym} onChange={(e) => void changeMonth(e.target.value)} /></label>
          <div className="row-actions">
            {canEdit ? <span className="small muted" role="status">{status}</span> : null}
            {canEdit ? <button className="button primary" disabled={saving || !dirty.length} onClick={() => void flush()}>{dirty.length ? "Salvar agora" : "Tudo salvo"}</button> : null}
            <button className="button" onClick={() => window.print()}>⎙ Imprimir</button>
          </div>
        </div>
      </section>
      {error ? <div className="error" role="alert">{error}</div> : null}
      <div className="grid cards">
        <article className="card kpi"><span className="small muted">Encontros lançados</span><b>{stats?.encounters ?? 0}</b></article>
        <article className="card kpi"><span className="small muted">Total mensal</span><b>{stats?.total ?? 0}</b></article>
        <article className="card kpi"><span className="small muted">Média por encontro</span><b>{stats?.average ?? 0}</b></article>
      </div>
      {ATTENDANCE_DOWS.map((dow) => {
        const config = ATTENDANCE_CONFIG[dow];
        const rows = attendanceRows(ym, dow);
        const days = monthDays(ym, dow);
        if (!days.length) return null;
        const dates = days.map((day) => `${ym}-${String(day).padStart(2, "0")}`);
        return (
          <AttendanceDay key={dow} dates={dates}>{(scope, picker) => (
          <section className={`card scale-sheet ${scope}`}>
            <div className="toolbar"><strong>{config.label}</strong><span className="small muted">{DAY_HOURS[dow]} · {days.length} encontro(s)</span></div>
            {picker}
            <div className="table-wrap">
              <table data-grid="">
                <thead><tr><th>Atividade / classificação</th>{dates.map((d) => <th key={d} data-day={d}>{br(d)}</th>)}</tr></thead>
                <tbody>
                  {rows.map((row) => "section" in row ? (
                    <tr key={row.section}><td colSpan={dates.length + 1}><strong>{row.section}</strong>{row.note ? <span className="small muted"> · {row.note}</span> : null}</td></tr>
                  ) : (
                    <tr key={row.id}>
                      <td>{row.label}</td>
                      {dates.map((date) => {
                        const key = `${date}|${row.id}`;
                        return (
                          <td key={date} data-day={date}>
                            <input type="number" min={0} step={1} inputMode="numeric" disabled={!canEdit || loading} value={cell(key)}
                              aria-label={`${row.label} em ${br(date)}`}
                              onChange={(e) => change(key, e.currentTarget)} style={{ minHeight: 36, width: 80 }} />
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                  <tr><td><strong>TOTAL DO DIA</strong><br /><span className="small muted">Soma automática</span></td>{dates.map((date) => <td key={date} data-day={date}><strong>{dayTotal(date, dow)}</strong></td>)}</tr>
                </tbody>
              </table>
            </div>
          </section>
          )}</AttendanceDay>
        );
      })}
      <p className="small muted">Os números são salvos sozinhos logo depois de digitados, e cada salvamento fica no Dedo-duro. O total do dia é a soma das participações nas atividades; o grupo Recepção / Atendimento não entra na soma. Uma pessoa em mais de uma atividade pode aparecer mais de uma vez na soma.</p>
    </div>
  );
}

/** Celular: uma data por vez em cada folha de frequência. */
function AttendanceDay({ dates, children }: { dates: string[]; children: (scope: string, picker: ReactNode) => ReactNode }) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  const mobile = useMobileDay(dates.map((d) => ({ key: d, label: `${d.slice(8)}/${d.slice(5, 7)}` })), today);
  return <>{children(mobile.scope, mobile.picker)}</>;
}
