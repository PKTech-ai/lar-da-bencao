"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api, postJson } from "@/lib/client-api";
import { guessAccount, guessPaymentMethod, nameScore, nameTokens } from "@/lib/extrato-conciliacao";
import { COST_CENTERS, PAYMENT_METHODS } from "@/lib/resources/defs/tesouraria";
import { brDate, formatMoney } from "@/lib/resources/types";

export type StatementLine = {
  id: string; line_date: string; description: string; amount_cents: string; document: string; status: string;
  entry_id: string | null; contribution_id: string | null; reason: string; filename: string; format: string;
  /** Início de histórico da regra que conciliou a linha (lote com "Lembrar" ou importação). */
  rule_pattern: string | null;
  /** Classificação feita pelo link do extrato (o administrativo escolhe a conta; a Tesouraria lança). */
  class_kind: "account" | "contribution" | null; class_account_code: string | null; class_account_name: string | null;
  class_note: string; classified_name: string; classified_day: string | null;
  /** Mensalidade classificada pelo link: de quem é e de que mês. */
  class_worker_id: string | null; class_worker_name: string | null; class_month: string | null;
  linked: { kind: "entry"; date: string; description: string; account: string } | { kind: "contribution"; worker: string; month: string } | null;
  suggestions: { id: string; entry_date: string; description: string; amount_cents: string; nature: string }[] | null;
};

type Candidates = {
  line: { id: string; line_date: string; description: string; amount_cents: number; document: string; status: string };
  entries: { id: string; entry_date: string; description: string; amount_cents: string; account_code: string; account_name: string; nature: string; fund_source: string; payment_method: string }[];
  accounts: { code: string; name: string; nature: string; account_group: string }[];
  contributions: {
    month: string; status: string;
    workers: { worker_id: string; full_name: string; expected_cents: string; contribution_id: string | null; paid_cents: string; paid_date: string | null; linked: boolean }[];
  };
  capabilities: { launch: boolean; contribution: boolean };
};

type Tab = "existing" | "new" | "contribution";
type Send = (body: Record<string, unknown>, message: string) => void;

const monthLabel = (month: string) => month.split("-").reverse().join("/");
const plain = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const shiftDate = (iso: string, days: number) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
/** Janela de datas dos lançamentos que aparecem para vincular (a mesma do servidor). */
const WINDOW_DAYS = 45;

/** O que a linha concilia, em texto (tabela e busca). */
export function linkedText(line: StatementLine) {
  if (!line.linked) return "";
  return line.linked.kind === "entry"
    ? `${brDate(line.linked.date)} — ${line.linked.description} (${line.linked.account})`
    : `contribuição de ${line.linked.worker} (${monthLabel(line.linked.month)})`;
}

/**
 * Abre na opção que mais provavelmente resolve: o lançamento que já existe, o Pix de um trabalhador ou lançar novo
 * (a classificação do link do extrato manda: mensalidade abre em Contribuição; conta abre em Lançar).
 */
function firstTab(data: Candidates, line: StatementLine): Tab {
  if (data.entries.length) return "existing";
  if (line.class_kind === "contribution" && data.capabilities.contribution) return "contribution";
  if (line.class_kind === "account" && data.capabilities.launch) return "new";
  if (data.capabilities.contribution) {
    const tokens = nameTokens(line.description);
    if (data.contributions.workers.some((w) => nameScore(tokens, w.full_name) >= 2)) return "contribution";
  }
  return data.capabilities.launch ? "new" : "existing";
}

/**
 * Janela para conciliar uma linha do extrato direto por aqui: vincular a um lançamento que já existe, lançar a
 * receita/despesa nova já conciliada ou, numa entrada, vincular à contribuição do trabalhador.
 * Fica fora da tabela (no celular, a tabela continua virando cartões).
 */
export function LinkLineDialog({ line, onClose, onDone }: { line: StatementLine; onClose: () => void; onDone: (message: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<Candidates | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [month, setMonth] = useState(line.class_month ?? line.line_date.slice(0, 7));
  const [who, setWho] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const amount = Number(line.amount_cents);
  const incoming = amount > 0;

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    let alive = true;
    api<Candidates>(`/api/tesouraria/conciliacao?line=${line.id}&month=${month}`)
      .then((result) => {
        if (!alive) return;
        setError("");
        setData(result);
        setTab((current) => current ?? firstTab(result, line));
      })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [line, month]);

  const send: Send = (body, message) => {
    setBusy(true); setError("");
    void postJson("/api/tesouraria/conciliacao", { line_id: line.id, ...body })
      .then(() => onDone(message))
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };

  return (
    <dialog
      ref={ref} className="statement-dialog" aria-labelledby="statementLinkTitle" onClose={onClose}
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}
    >
      <div>
        <header>
          <h2 id="statementLinkTitle">Vincular {incoming ? "entrada" : "saída"} do extrato</h2>
          <button type="button" className="button" onClick={() => ref.current?.close()} aria-label="Fechar">✕</button>
        </header>
        <div className="statement-line-summary">
          <span className="small muted">{brDate(line.line_date)} · {incoming ? "entrada" : "saída"}{line.document ? ` · doc. ${line.document}` : ""}</span>
          <b>{formatMoney(Math.abs(amount))}</b>
          <span>{line.description}</span>
          {line.class_kind || line.class_note ? (
            <span className="small">
              Classificada por {line.classified_name || "link"}: {line.class_kind === "contribution"
                ? (line.class_worker_name ? `mensalidade de ${line.class_worker_name} (${monthLabel(line.class_month ?? "")})` : "mensalidade de trabalhador")
                : line.class_kind === "account" ? `${line.class_account_code} — ${line.class_account_name ?? ""}` : "sem conta"}{line.class_note ? ` · “${line.class_note}”` : ""}
            </span>
          ) : null}
        </div>
        {error ? <div className="error" role="alert">{error}</div> : null}
        {!data ? (error ? null : <p className="small muted" role="status">Procurando lançamentos…</p>) : (
          <>
            <div className="day-picker" role="group" aria-label="Vincular a">
              <button type="button" aria-pressed={tab === "existing"} onClick={() => setTab("existing")}>Lançamento existente ({data.entries.length})</button>
              {data.capabilities.launch ? <button type="button" aria-pressed={tab === "new"} onClick={() => setTab("new")}>Lançar {incoming ? "receita" : "despesa"} nova</button> : null}
              {data.capabilities.contribution ? <button type="button" aria-pressed={tab === "contribution"} onClick={() => setTab("contribution")}>Contribuição de trabalhador</button> : null}
            </div>
            {tab === "existing" ? <ExistingEntries line={line} data={data} busy={busy} send={send} /> : null}
            {tab === "new" && data.capabilities.launch ? <NewEntryForm line={line} accounts={data.accounts} busy={busy} send={send} /> : null}
            {tab === "contribution" && data.capabilities.contribution
              ? <ContributionPicker line={line} data={data} month={month} setMonth={setMonth} who={who} setWho={setWho} busy={busy} send={send} />
              : null}
            {/* Exceção (ex.: transferência entre contas da Casa): fica aqui, fora da linha da tabela. */}
            <details className="statement-ignore">
              <summary>Deixar esta linha fora da conciliação</summary>
              <form onSubmit={(event) => {
                event.preventDefault();
                send({ action: "ignore", reason: String(new FormData(event.currentTarget).get("reason") ?? "").trim() }, "Linha deixada fora da conciliação.");
              }}>
                <label>Motivo *<input name="reason" required minLength={3} maxLength={500} placeholder="Ex.: transferência entre contas da Casa" /></label>
                <button type="submit" className="button" disabled={busy}>Deixar fora</button>
              </form>
            </details>
          </>
        )}
      </div>
    </dialog>
  );
}

function ExistingEntries({ line, data, busy, send }: { line: StatementLine; data: Candidates; busy: boolean; send: Send }) {
  const amount = Number(line.amount_cents);
  const incoming = amount > 0;
  return (
    <>
      <div className="quick-list">
        {data.entries.map((entry) => (
          <div key={entry.id} className="quick-item quick-loan">
            <span>
              <b>{brDate(entry.entry_date)} — {entry.description}</b>
              <small>{entry.account_code} — {entry.account_name} · {entry.payment_method} · origem {entry.fund_source}</small>
            </span>
            <button
              type="button" className="button primary" disabled={busy}
              onClick={() => send({ action: "match", entry_id: entry.id }, `Linha conciliada com o lançamento de ${brDate(entry.entry_date)} — ${entry.description}.`)}
            >Vincular</button>
          </div>
        ))}
      </div>
      {!data.entries.length ? (
        <p className="notice">
          Nenhum lançamento de {incoming ? "receita" : "despesa"} de {formatMoney(Math.abs(amount))} sem conciliação entre {brDate(shiftDate(line.line_date, -WINDOW_DAYS))} e {brDate(shiftDate(line.line_date, WINDOW_DAYS))}.
          {data.capabilities.launch ? ` Use “Lançar ${incoming ? "receita" : "despesa"} nova” para lançar agora, já conciliado.` : ""}
        </p>
      ) : null}
      <p className="small muted">Aparecem os lançamentos com o mesmo valor, até {WINDOW_DAYS} dias antes ou depois da data da linha, que ainda não estão conciliados com outra linha.</p>
    </>
  );
}

function NewEntryForm({ line, accounts, busy, send }: { line: StatementLine; accounts: Candidates["accounts"]; busy: boolean; send: Send }) {
  const amount = Number(line.amount_cents);
  const incoming = amount > 0;
  const groups = useMemo(() => {
    const map = new Map<string, Candidates["accounts"]>();
    for (const account of accounts) map.set(account.account_group, [...(map.get(account.account_group) ?? []), account]);
    return [...map.entries()];
  }, [accounts]);
  // A conta escolhida pelo link do extrato vem primeiro; senão, a tarifa bancária adivinhada.
  const classified = line.class_kind === "account" && accounts.some((a) => a.code === line.class_account_code) ? line.class_account_code ?? "" : "";
  const guessed = classified || guessAccount(line.description, amount);
  const hasGuess = accounts.some((a) => a.code === guessed);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const entry = Object.fromEntries(["account_code", "description", "cost_center", "payment_method", "notes"].map((name) => [name, String(form.get(name) ?? "").trim()]));
    const account = accounts.find((a) => a.code === entry.account_code);
    send({ action: "create", entry }, `${incoming ? "Receita" : "Despesa"} lançada (${account ? `${account.code} — ${account.name}` : entry.account_code}) e linha conciliada.`);
  }

  return (
    <form className="form-stack" onSubmit={submit}>
      <div className="form-row">
        <label>Data<input value={brDate(line.line_date)} readOnly /></label>
        <label>Valor<input value={formatMoney(Math.abs(amount))} readOnly /></label>
        <label style={{ gridColumn: "1 / -1" }}>Conta do plano de contas *
          <select name="account_code" required defaultValue={hasGuess ? guessed : ""}>
            <option value="">Selecione</option>
            {groups.map(([group, list]) => (
              <optgroup key={group} label={group}>
                {list.map((a) => <option key={a.code} value={a.code}>{a.code} — {a.name}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        <label style={{ gridColumn: "1 / -1" }}>Descrição *<input name="description" required maxLength={250} defaultValue={(line.class_note ? `${line.class_note} — ${line.description}` : line.description).slice(0, 250)} /></label>
        <label>Centro de custo *
          <select name="cost_center" required defaultValue={hasGuess && !classified ? "Institucional / Administração" : ""}>
            <option value="">Selecione</option>
            {COST_CENTERS.map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>Forma de pagamento *
          <select name="payment_method" required defaultValue={guessPaymentMethod(line.description)}>
            {PAYMENT_METHODS.map((m) => <option key={m}>{m}</option>)}
          </select>
        </label>
        <label style={{ gridColumn: "1 / -1" }}>Observações<textarea name="notes" rows={2} maxLength={1000} /></label>
      </div>
      <p className="small muted">
        Entra em Lançamentos e no Caixa Mensal com origem Banco, com a data e o valor da linha{line.document ? " e o documento como referência" : ""}.
        {incoming ? " Pix de trabalhador (contribuição mensal) vai em “Contribuição de trabalhador”, para a receita não contar duas vezes." : ""}
      </p>
      <div className="row-actions"><button type="submit" className="button primary" disabled={busy}>Lançar e conciliar</button></div>
    </form>
  );
}

function ContributionPicker({ line, data, month, setMonth, who, setWho, busy, send }: {
  line: StatementLine; data: Candidates; month: string; setMonth: (month: string) => void; who: string; setWho: (who: string) => void; busy: boolean; send: Send;
}) {
  const value = Math.abs(Number(line.amount_cents));
  const tokens = useMemo(() => nameTokens(line.description), [line.description]);
  // Primeiro quem foi escolhido pelo link do extrato; depois os nomes parecidos com o histórico e quem tem o valor
  // combinado igual ao da linha. Sem busca, se algum nome combina, só eles aparecem (para não clicar na pessoa errada).
  const chosen = line.class_kind === "contribution" ? line.class_worker_id : null;
  const list = useMemo(() => {
    const terms = plain(who).split(/\s+/).filter(Boolean);
    const scored = data.contributions.workers.map((w) => ({
      ...w, chosen: w.worker_id === chosen, score: nameScore(tokens, w.full_name), sameValue: Number(w.expected_cents) === value
    }));
    const sorted = scored.sort((a, b) => Number(b.chosen) - Number(a.chosen) || b.score - a.score || Number(b.sameValue) - Number(a.sameValue)
      || a.full_name.localeCompare(b.full_name, "pt-BR"));
    if (terms.length) return sorted.filter((w) => terms.every((t) => plain(w.full_name).includes(t)));
    return (sorted.some((w) => w.chosen || w.score > 0) ? sorted.filter((w) => w.chosen || w.score > 0) : sorted).slice(0, 8);
  }, [data.contributions.workers, tokens, who, value, chosen]);
  const closed = data.contributions.status !== "Aberto";

  return (
    <>
      <div className="filters statement-filters">
        <label>Mês da contribuição<input type="month" value={month} onChange={(e) => { if (e.target.value) setMonth(e.target.value); }} /></label>
        <label>Trabalhador<input type="search" value={who} onChange={(e) => setWho(e.target.value)} placeholder="Digite o nome" /></label>
      </div>
      {closed ? <p className="notice">O caixa de {monthLabel(month)} está fechado: só dá para vincular contribuição que já estava registrada.</p> : null}
      <div className="quick-list">
        {list.map((w, index) => {
          const paid = Number(w.paid_cents);
          const state = w.linked ? "linked" : paid > 0 ? (paid === value ? "paid" : "different") : "open";
          const situation = state === "open" ? `ainda sem recebimento em ${monthLabel(month)}`
            : state === "linked" ? "já conciliada com outra linha do extrato"
              : `recebido ${formatMoney(paid)}${w.paid_date ? ` em ${brDate(w.paid_date)}` : ""}${state === "different" ? " — valor diferente desta linha" : ""}`;
          return (
            <div key={w.worker_id} className="quick-item quick-loan">
              <span><b>{w.full_name}</b><small>{w.chosen ? `Escolhido por ${line.classified_name || "link"} · ` : ""}Combinado {formatMoney(w.expected_cents)} · {situation}</small></span>
              {state === "open" || state === "paid" ? (
                <button
                  type="button" className={index === 0 && (w.chosen || w.score > 0 || who) ? "button primary" : "button"} disabled={busy || (closed && state === "open")}
                  onClick={() => send(
                    { action: "contribution", worker_id: w.worker_id, reference_month: month },
                    `Linha conciliada com a contribuição de ${w.full_name} (${monthLabel(month)})${state === "open" ? "; o recebimento foi registrado em Contribuições" : ""}.`
                  )}
                >{state === "open" ? "Registrar e vincular" : "Vincular"}</button>
              ) : null}
            </div>
          );
        })}
      </div>
      {!list.length ? <p className="small muted">Nenhum trabalhador ativo com esse nome.</p> : null}
      <p className="small muted">
        {who ? "" : "Os nomes mais parecidos com o histórico aparecem primeiro; digite para achar outro. "}
        “Registrar e vincular” marca a contribuição do mês como recebida ({formatMoney(value)} em {brDate(line.line_date)}). A contribuição já entra como receita do mês, sem lançamento.
      </p>
    </>
  );
}
