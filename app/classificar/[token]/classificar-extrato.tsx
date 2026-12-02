"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { nameScore, nameTokens } from "@/lib/extrato-conciliacao";
import { brDate, formatMoney } from "@/lib/resources/types";

type Line = {
  id: string; line_date: string; description: string; amount_cents: string; document: string;
  class_kind: "account" | "contribution" | null; class_account_code: string | null; class_note: string;
  /** Mensalidade: de quem é e de que mês. */
  class_worker_id: string | null; class_month: string | null;
};
type Account = { code: string; name: string; nature: string; account_group: string };
type Worker = { id: string; full_name: string };
type Data = { month: string; recipient: string; lines: Line[]; accounts: Account[]; workers: Worker[] };
/** O que muda numa classificação (o resto continua como está na linha). */
type Change = { value?: string; note?: string; worker?: string; month?: string };
type Phase = "loading" | "ready" | "gone";
type Save = { state: "saving" | "saved" | "error"; message?: string };

const CONTRIBUTION = "contribution";
const plain = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const NATURES = { in: ["Receita", "Transferência"], out: ["Despesa", "Transferência"] } as const;
const SHOW = [["missing", "Faltam classificar"], ["", "Todas"], ["done", "Classificadas"]] as const;
const KINDS = [["", "Entradas e saídas"], ["in", "Só entradas"], ["out", "Só saídas"]] as const;

const valueOf = (line: Line) => (line.class_kind === "contribution" ? CONTRIBUTION : line.class_account_code ?? "");
/** Classificada de vez: com a conta, ou mensalidade com o trabalhador escolhido. */
const isDone = (line: Line) => line.class_kind === "account" || (line.class_kind === "contribution" && Boolean(line.class_worker_id));
const missingWorker = (line: Line) => line.class_kind === "contribution" && !line.class_worker_id;

async function call<T>(url: string, init?: RequestInit) {
  const response = await fetch(url, { cache: "no-store", ...init, headers: { "Content-Type": "application/json" } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error ?? "Não foi possível salvar. Tente de novo."), { status: response.status });
  return body as T;
}

/** Lista das linhas a conciliar do mês (sem senha): a pessoa do link escolhe a conta de cada uma; a Tesouraria confere e lança. */
export function ClassificarExtrato({ token, recipient }: { token: string; recipient: string }) {
  const url = `/api/public/extrato/${token}`;
  const [phase, setPhase] = useState<Phase>("loading");
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [saves, setSaves] = useState<Record<string, Save>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [q, setQ] = useState("");
  const [show, setShow] = useState<(typeof SHOW)[number][0]>("missing");
  const [kind, setKind] = useState<(typeof KINDS)[number][0]>("");

  const handleFailure = useCallback((caught: unknown) => {
    const status = (caught as { status?: number }).status;
    if (status === 404 || status === 403) { setPhase("gone"); setError((caught as Error).message); return true; }
    return false;
  }, []);

  const load = useCallback(() => call<Data>(url)
    .then((body) => { setData(body); setPhase("ready"); setError(""); })
    .catch((caught) => { if (!handleFailure(caught)) setError((caught as Error).message); }), [url, handleFailure]);
  useEffect(() => { void load(); }, [load]);

  // Cada gravação manda a classificação inteira da linha (conta, observação e, na mensalidade, trabalhador e mês).
  function save(line: Line, change: Change) {
    const value = change.value ?? valueOf(line);
    const contribution = value === CONTRIBUTION;
    const body = {
      action: "classify", line_id: line.id, note: change.note ?? (notes[line.id] ?? line.class_note).trim(),
      kind: contribution ? "contribution" : value ? "account" : "",
      account_code: value && !contribution ? value : "",
      worker_id: contribution ? change.worker ?? line.class_worker_id ?? "" : "",
      month: contribution ? change.month ?? line.class_month ?? "" : ""
    };
    setSaves((current) => ({ ...current, [line.id]: { state: "saving" } }));
    void call<Pick<Line, "class_kind" | "class_account_code" | "class_note" | "class_worker_id" | "class_month">>(url, { method: "POST", body: JSON.stringify(body) })
      .then((saved) => {
        setData((current) => current && { ...current, lines: current.lines.map((l) => (l.id === line.id ? { ...l, ...saved } : l)) });
        setSaves((current) => ({ ...current, [line.id]: { state: "saved" } }));
      })
      .catch((caught) => {
        if (handleFailure(caught)) return;
        setSaves((current) => ({ ...current, [line.id]: { state: "error", message: (caught as Error).message } }));
      });
  }

  const groups = useMemo(() => {
    const build = (natures: readonly string[]) => {
      const map = new Map<string, Account[]>();
      for (const account of data?.accounts ?? []) {
        if (natures.includes(account.nature)) map.set(account.account_group, [...(map.get(account.account_group) ?? []), account]);
      }
      return [...map.entries()];
    };
    return { in: build(NATURES.in), out: build(NATURES.out) };
  }, [data?.accounts]);

  const lines = useMemo(() => data?.lines ?? [], [data?.lines]);
  const workers = useMemo(() => data?.workers ?? [], [data?.workers]);
  const visible = useMemo(() => {
    const terms = plain(q).split(/\s+/).filter(Boolean);
    return lines.filter((line) => {
      const amount = Number(line.amount_cents);
      if (kind === "in" && amount < 0) return false;
      if (kind === "out" && amount >= 0) return false;
      if (show === "missing" && isDone(line) && !saves[line.id]) return false;
      if (show === "done" && !isDone(line)) return false;
      if (!terms.length) return true;
      const value = formatMoney(Math.abs(amount));
      const worker = workers.find((w) => w.id === line.class_worker_id)?.full_name ?? "";
      const haystack = plain([line.description, line.document, brDate(line.line_date), value, value.replace(/\./g, ""), line.class_note, worker].join(" "));
      return terms.every((term) => haystack.includes(term));
    });
  }, [lines, workers, q, kind, show, saves]);
  const done = lines.filter(isDone).length;

  if (phase === "loading") return error ? <div className="error" role="alert">{error}</div> : <p className="small muted" role="status">Abrindo…</p>;
  if (phase === "gone") return <div className="notice" role="alert">{error || "Link não encontrado. Peça um link novo à Tesouraria."}</div>;
  return (
    <div className="classify-body">
      <p>
        Olá, {recipient}. Para cada movimento do banco, escolha a <strong>conta do plano de contas</strong> e, se quiser, escreva o que é
        (ex.: conta de luz, doação, manutenção). Na mensalidade de trabalhador, escolha também <strong>de quem é</strong> e o mês.
        Cada escolha é salva na hora. A Tesouraria confere e lança.
      </p>
      {error ? <div className="error" role="alert">{error}</div> : null}
      <div className="classify-progress" role="status">
        <b>{done} de {lines.length} classificada(s)</b>
        <progress max={Math.max(lines.length, 1)} value={done} aria-label="Classificadas" />
      </div>
      <div className="classify-filters">
        <label>Procurar<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Nome, histórico ou valor" /></label>
        <label>Mostrar
          <select value={show} onChange={(e) => setShow(e.target.value as typeof show)}>
            {SHOW.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>Tipo
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            {KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>
      {!lines.length ? <div className="notice">Não há movimento para classificar neste mês. Obrigado!</div> : null}
      {lines.length && !visible.length ? <p className="small muted">{show === "missing" ? "Tudo classificado. Obrigado!" : "Nenhum movimento com este filtro."}</p> : null}
      <ul className="classify-list">
        {visible.map((line) => {
          const amount = Number(line.amount_cents);
          const side = amount > 0 ? "in" : "out";
          const status = saves[line.id];
          const note = notes[line.id] ?? line.class_note;
          return (
            <li key={line.id} className={`classify-line${isDone(line) ? " is-done" : ""}`}>
              <div className="classify-info">
                <span className="small muted">{brDate(line.line_date)} · {side === "in" ? "entrada" : "saída"}{line.document ? ` · doc. ${line.document}` : ""}</span>
                <b className={side === "in" ? "classify-in" : "classify-out"}>{side === "in" ? "+" : "−"} {formatMoney(Math.abs(amount))}</b>
                <span className="classify-desc">{line.description}</span>
              </div>
              <div className="classify-fields">
                <label>Conta
                  <select value={valueOf(line)} onChange={(e) => save(line, { value: e.target.value, worker: "", month: "" })}>
                    <option value="">Escolha a conta</option>
                    {side === "in" ? (
                      <optgroup label="Trabalhadores">
                        <option value={CONTRIBUTION}>Mensalidade de trabalhador (contribuição mensal)</option>
                      </optgroup>
                    ) : null}
                    {groups[side].map(([group, list]) => (
                      <optgroup key={group} label={group}>
                        {list.map((a) => <option key={a.code} value={a.code}>{a.code} — {a.name}</option>)}
                      </optgroup>
                    ))}
                  </select>
                </label>
                {line.class_kind === "contribution" ? <WorkerFields line={line} workers={workers} onChange={(change) => save(line, change)} /> : null}
                <label>O que é (opcional)
                  <input
                    value={note} maxLength={300} placeholder={side === "in" ? "Ex.: doação, venda do bazar" : "Ex.: conta de luz, manutenção"}
                    onChange={(e) => setNotes((current) => ({ ...current, [line.id]: e.target.value }))}
                    onBlur={() => { if (note.trim() !== line.class_note) save(line, { note: note.trim() }); }}
                  />
                </label>
                <span
                  className={`small classify-status${status?.state === "error" ? " is-error" : status?.state !== "saving" && missingWorker(line) ? " is-missing" : ""}`}
                  role={status?.state === "error" ? "alert" : "status"}
                >
                  {status?.state === "saving" ? "Salvando…" : status?.state === "error" ? status.message
                    : missingWorker(line) ? "Falta escolher o trabalhador." : status?.state === "saved" ? "Salvo ✓" : isDone(line) ? "Classificada" : ""}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Mensalidade: de quem é (os nomes parecidos com o do Pix vêm primeiro) e de que mês (o da linha, se não mudar). */
function WorkerFields({ line, workers, onChange }: { line: Line; workers: Worker[]; onChange: (change: Change) => void }) {
  const similar = useMemo(() => {
    const tokens = nameTokens(line.description);
    return workers.map((w) => ({ ...w, score: nameScore(tokens, w.full_name) })).filter((w) => w.score > 0)
      .sort((a, b) => b.score - a.score || a.full_name.localeCompare(b.full_name, "pt-BR")).slice(0, 8);
  }, [line.description, workers]);
  const month = line.class_month ?? line.line_date.slice(0, 7);
  return (
    <div className="classify-worker">
      <label>De quem é a mensalidade *
        <select value={line.class_worker_id ?? ""} onChange={(e) => onChange({ worker: e.target.value, month })} aria-invalid={!line.class_worker_id}>
          <option value="">Escolha o trabalhador</option>
          {similar.length ? (
            <optgroup label="Nome parecido com o do Pix">
              {similar.map((w) => <option key={`s${w.id}`} value={w.id}>{w.full_name}</option>)}
            </optgroup>
          ) : null}
          <optgroup label="Todos os trabalhadores">
            {workers.map((w) => <option key={w.id} value={w.id}>{w.full_name}</option>)}
          </optgroup>
        </select>
      </label>
      <label>Mês da mensalidade
        <input
          type="month" value={month} required
          onChange={(e) => { if (e.target.value && line.class_worker_id) onChange({ month: e.target.value }); }}
          disabled={!line.class_worker_id}
        />
      </label>
    </div>
  );
}
