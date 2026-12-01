"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { StatementLine } from "@/components/modules/extrato-vincular";
import { api, postJson } from "@/lib/client-api";
import { CONTRIBUTION_ACCOUNT, genericPattern, guessAccount, guessPaymentMethod, historyKey, ruleMatches, suggestedPattern } from "@/lib/extrato-conciliacao";
import { COST_CENTERS, PAYMENT_METHODS } from "@/lib/resources/defs/tesouraria";
import { brDate, formatMoney } from "@/lib/resources/types";

/**
 * Lote e regras do extrato. Lote: as linhas filtradas viram, cada uma, um lançamento já conciliado com a conta
 * escolhida. Regra: "histórico que começa com 'Tarifa Pix' vai para esta conta" — ao importar o próximo extrato,
 * essas linhas entram lançadas e conciliadas sozinhas (lib/treasury-rules.ts).
 */

export type StatementRule = {
  id: string; pattern: string; direction: "in" | "out"; account_code: string; account_name: string;
  cost_center: string; payment_method: string; uses: number;
};
export type RuledResult = { applied: number; skipped: number; total_cents: number; reason: string };
type Direction = StatementRule["direction"];
type Account = { code: string; name: string; nature: string; account_group: string; is_parent: boolean; active: boolean };
type Choice = { account_code: string; cost_center: string; payment_method: string };

const NATURES: Record<Direction, string[]> = { in: ["Receita", "Transferência"], out: ["Despesa", "Transferência"] };
const directionOf = (line: StatementLine): Direction => (Number(line.amount_cents) > 0 ? "in" : "out");
const side = (direction: Direction, count = 1) => (direction === "in" ? "entrada" : "saída") + (count === 1 ? "" : "s");
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

const monthLabel = (month: string) => month.split("-").reverse().join("/");
const DEFAULT_CENTER = "Institucional / Administração";

/** O que as regras fizeram (ao importar ou pelo botão), em texto para a mensagem da tela. */
export function ruledText(result: RuledResult | null | undefined) {
  if (!result) return "";
  if (result.reason === "closed") return " O caixa do mês está fechado: as regras automáticas não foram aplicadas.";
  return (result.applied ? ` ${result.applied} linha(s) lançada(s) e conciliada(s) pelas regras (${formatMoney(result.total_cents)}).` : "")
    + (result.skipped ? ` ${result.skipped} linha(s) batem com uma regra mas ficaram a conciliar (já têm lançamento igual ou a conta não aceita lançamento).` : "");
}

/** Contas que podem receber o lote ou a regra: analíticas, ativas, do lado certo e nunca a contribuição mensal. */
function useAccounts(direction: Direction | null) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    api<{ accounts: Account[] }>("/api/tesouraria/contas")
      .then((body) => { if (alive) setAccounts(body.accounts); })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, []);
  const list = useMemo(() => (accounts ?? []).filter((a) => direction && !a.is_parent && a.active && a.code !== CONTRIBUTION_ACCOUNT
    && NATURES[direction].includes(a.nature)), [accounts, direction]);
  return { accounts: list, loaded: accounts !== null, error };
}

function ChoiceFields({ accounts, direction, value, onChange }: { accounts: Account[]; direction: Direction; value: Choice; onChange: (next: Choice) => void }) {
  const groups = useMemo(() => {
    const map = new Map<string, Account[]>();
    for (const account of accounts) map.set(account.account_group, [...(map.get(account.account_group) ?? []), account]);
    return [...map.entries()];
  }, [accounts]);
  return (
    <>
      <label style={{ gridColumn: "1 / -1" }}>Conta do plano de contas *
        <select required value={value.account_code} onChange={(e) => onChange({ ...value, account_code: e.target.value })}>
          <option value="">Selecione</option>
          {groups.map(([group, list]) => (
            <optgroup key={group} label={group}>
              {list.map((a) => <option key={a.code} value={a.code}>{a.code} — {a.name}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
      <label>Centro de custo *
        <select required value={value.cost_center} onChange={(e) => onChange({ ...value, cost_center: e.target.value })}>
          <option value="">Selecione</option>
          {COST_CENTERS.map((c) => <option key={c}>{c}</option>)}
        </select>
      </label>
      <label>Forma de {direction === "in" ? "recebimento" : "pagamento"} *
        <select required value={value.payment_method} onChange={(e) => onChange({ ...value, payment_method: e.target.value })}>
          {PAYMENT_METHODS.map((m) => <option key={m}>{m}</option>)}
        </select>
      </label>
    </>
  );
}

const only = <T,>(values: T[]) => (new Set(values).size === 1 ? values[0] : undefined);

/**
 * Lançar em lote as linhas filtradas (a conciliar e sem lançamento igual): cada uma vira o seu lançamento, com a sua
 * data, valor e histórico, origem Banco, já conciliado. "Lembrar" guarda a regra para os próximos extratos.
 */
export function BatchDialog({ lines, skipped, search, rules, onClose, onDone }: {
  lines: StatementLine[]; skipped: number; search: string; rules: StatementRule[]; onClose: () => void; onDone: (message: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const direction = only(lines.map(directionOf)) ?? null;
  const { accounts, loaded, error: accountsError } = useAccounts(direction);
  const guessed = only(lines.map((l) => guessAccount(l.description, Number(l.amount_cents)))) ?? "";
  const [choice, setChoice] = useState<Choice>({
    account_code: "", cost_center: guessed ? DEFAULT_CENTER : "", payment_method: only(lines.map((l) => guessPaymentMethod(l.description))) ?? "Não informado"
  });
  const [touched, setTouched] = useState(false);
  const account = touched ? choice.account_code : choice.account_code || (accounts.some((a) => a.code === guessed) ? guessed : "");
  const suggested = useMemo(() => suggestedPattern(lines.map((l) => l.description), search), [lines, search]);
  // Já vem marcado só para tarifa bancária (a conta é óbvia); nas demais, quem lança decide.
  const [remember, setRemember] = useState(Boolean(guessed) && historyKey(suggested).length >= 4 && !genericPattern(suggested));
  const [pattern, setPattern] = useState(suggested);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = historyKey(pattern);
  const matching = key.length >= 4 ? lines.filter((l) => ruleMatches(key, l.description)).length : 0;
  const generic = remember && genericPattern(pattern);
  const existing = direction ? rules.find((r) => r.direction === direction && historyKey(r.pattern) === key) : undefined;
  const total = lines.reduce((sum, l) => sum + Math.abs(Number(l.amount_cents)), 0);
  const accountName = accounts.find((a) => a.code === account);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!direction) return;
    setBusy(true); setError("");
    void postJson<{ launched: number; total_cents: number; account: string; rule: { pattern: string; matched: number } | null }>("/api/tesouraria/conciliacao", {
      action: "batch", line_ids: lines.map((l) => l.id), entry: { ...choice, account_code: account }, rule: remember ? { pattern } : undefined
    })
      .then((result) => onDone(
        `${result.launched} ${side(direction, result.launched)} ${plural(result.launched, "lançada", "lançadas")} em ${result.account} (${formatMoney(result.total_cents)}) e ${plural(result.launched, "conciliada", "conciliadas")}.`
        + (result.rule ? ` Regra “${result.rule.pattern}” guardada: nos próximos extratos essas linhas entram lançadas e conciliadas sozinhas.` : "")
      ))
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  return (
    <dialog
      ref={ref} className="statement-dialog" aria-labelledby="statementBatchTitle" onClose={onClose}
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}
    >
      <div>
        <header>
          <h2 id="statementBatchTitle">Lançar em lote{direction ? ` — ${lines.length} ${side(direction, lines.length)}` : ""}</h2>
          <button type="button" className="button" onClick={() => ref.current?.close()} aria-label="Fechar">✕</button>
        </header>
        {!direction ? (
          <p className="notice">O filtro tem entradas e saídas juntas. No filtro da coluna Valor, escolha Entradas ou Saídas e abra o lote de novo.</p>
        ) : (
          <>
            <div className="statement-line-summary">
              <span className="small muted">{lines.length} {plural(lines.length, "linha", "linhas")} a conciliar · total</span>
              <b>{formatMoney(total)}</b>
              <ul className="statement-batch-list">
                {lines.slice(0, 5).map((l) => (
                  <li key={l.id}><span>{brDate(l.line_date)} · {l.description}</span><span>{formatMoney(Math.abs(Number(l.amount_cents)))}</span></li>
                ))}
                {lines.length > 5 ? <li className="muted">e mais {lines.length - 5} linha(s)</li> : null}
              </ul>
            </div>
            {skipped ? <p className="small muted">{skipped} linha(s) do filtro já têm lançamento com o mesmo valor e ficam fora do lote: concilie essas pela sugestão.</p> : null}
            {error || accountsError ? <div className="error" role="alert">{error || accountsError}</div> : null}
            <form className="form-stack" onSubmit={submit}>
              <div className="form-row">
                <ChoiceFields
                  accounts={accounts} direction={direction} value={{ ...choice, account_code: account }}
                  onChange={(next) => { setTouched(true); setChoice(next); }}
                />
              </div>
              <fieldset className="statement-rule-box">
                <label className="check-inline"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Lembrar para os próximos extratos</label>
                {remember ? (
                  <>
                    <label>Histórico que começa com *
                      <input value={pattern} onChange={(e) => setPattern(e.target.value)} required minLength={4} maxLength={120} placeholder="Ex.: Tarifa Pix" />
                    </label>
                    <p className="small muted">
                      {key.length < 4 ? "Escreva pelo menos 4 letras do começo do histórico."
                        : `Vale para ${matching} de ${lines.length} ${plural(lines.length, "linha", "linhas")} deste lote. Ao importar os próximos extratos, toda ${side(direction)} cujo histórico começa com “${pattern.trim()}” entra lançada${accountName ? ` em ${accountName.code} — ${accountName.name}` : " nesta conta"} e conciliada (dá para desfazer).`}
                      {existing ? ` Já existe essa regra (${existing.account_code}): ela passa a usar o que você escolheu aqui.` : ""}
                    </p>
                    {generic ? <p className="notice" role="alert">Esse começo vale para todo Pix, transferência ou pagamento: a regra lançaria todos nesta conta{direction === "in" ? ", inclusive contribuições de trabalhador" : ""}. Escreva um começo mais específico ou desmarque “Lembrar”.</p> : null}
                    {!generic && key.length >= 4 && !matching ? <p className="notice">Nenhuma linha deste lote começa com esse texto: confira o início do histórico.</p> : null}
                  </>
                ) : null}
              </fieldset>
              <p className="small muted">
                Cada linha vira um lançamento com a sua data, valor e histórico, origem Banco{lines.some((l) => l.document) ? " e o documento como referência" : ""}, já conciliado. Entra em Lançamentos e no Caixa Mensal.
                {direction === "in" ? " Pix de trabalhador (contribuição mensal) não entra em lote: use “Vincular…”." : ""}
              </p>
              <div className="row-actions">
                <button type="submit" className="button primary" disabled={busy || !loaded || generic}>Lançar {lines.length === 1 ? "e conciliar" : `as ${lines.length} e conciliar`}</button>
              </div>
            </form>
          </>
        )}
      </div>
    </dialog>
  );
}

/** Mudar uma regra (o lado — entrada ou saída — não muda). */
function RuleForm({ rule, onCancel, onSaved }: { rule: StatementRule; onCancel: () => void; onSaved: (message: string) => void }) {
  const { accounts, loaded, error: accountsError } = useAccounts(rule.direction);
  const [choice, setChoice] = useState<Choice>({ account_code: rule.account_code, cost_center: rule.cost_center, payment_method: rule.payment_method });
  const [pattern, setPattern] = useState(rule.pattern);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError("");
    void postJson("/api/tesouraria/regras", { action: "save", id: rule.id, pattern, ...choice })
      .then(() => onSaved(`Regra “${pattern.trim()}” alterada. Vale para os próximos extratos; o que ela já lançou continua como estava.`))
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  return (
    <form className="form-stack statement-rule-edit" onSubmit={submit}>
      {error || accountsError ? <div className="error" role="alert">{error || accountsError}</div> : null}
      <div className="form-row">
        <label style={{ gridColumn: "1 / -1" }}>{side(rule.direction) === "entrada" ? "Entrada" : "Saída"} cujo histórico começa com *
          <input value={pattern} onChange={(e) => setPattern(e.target.value)} required minLength={4} maxLength={120} />
        </label>
        <ChoiceFields accounts={accounts} direction={rule.direction} value={choice} onChange={setChoice} />
      </div>
      <div className="row-actions">
        <button type="submit" className="button primary" disabled={busy || !loaded}>Salvar regra</button>
        <button type="button" className="button" onClick={onCancel} disabled={busy}>Cancelar</button>
      </div>
    </form>
  );
}

/** Lista das regras automáticas do extrato: mudar, apagar e aplicar às linhas a conciliar do mês. */
export function StatementRulesPanel({ rules, month, pending, canEdit, onDone, onError }: {
  rules: StatementRule[]; month: string; pending: number; canEdit: boolean; onDone: (message: string) => void; onError: (message: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function run(body: Record<string, unknown>, message: (result: RuledResult) => string) {
    setBusy(true);
    void postJson<RuledResult>("/api/tesouraria/regras", body)
      .then((result) => onDone(message(result)))
      .catch((e: Error) => onError(e.message))
      .finally(() => setBusy(false));
  }

  function remove(rule: StatementRule) {
    if (!window.confirm(`Apagar a regra “${rule.pattern}”?\n\nOs lançamentos e conciliações que ela já fez continuam. Só os próximos extratos deixam de usar a regra.`)) return;
    run({ action: "delete", id: rule.id }, () => `Regra “${rule.pattern}” apagada.`);
  }

  return (
    <details className="card statement-rules no-print">
      <summary>Regras automáticas ({rules.length})</summary>
      <p className="small muted">
        Ao importar o extrato, cada linha a conciliar cujo histórico começa com o texto de uma regra entra lançada na conta da regra e conciliada.
        Linha que já tem lançamento com o mesmo valor fica para você conciliar pela sugestão.
        {canEdit ? " Para criar uma regra, filtre o histórico (ex.: “Tarifa Pix”), use “Lançar em lote” e marque “Lembrar para os próximos extratos”." : ""}
      </p>
      {rules.length ? (
        <div className="quick-list">
          {rules.map((rule) => (editing === rule.id ? (
            <RuleForm key={rule.id} rule={rule} onCancel={() => setEditing(null)} onSaved={(message) => { setEditing(null); onDone(message); }} />
          ) : (
            <div key={rule.id} className="quick-item">
              <span>
                <b>{rule.direction === "in" ? "Entrada" : "Saída"} que começa com “{rule.pattern}”</b>
                <small>{rule.account_code} — {rule.account_name} · {rule.cost_center} · {rule.payment_method} · usada em {rule.uses} linha(s)</small>
              </span>
              {canEdit ? (
                <div className="row-actions">
                  <button type="button" className="button" disabled={busy} onClick={() => setEditing(rule.id)}>Mudar</button>
                  <button type="button" className="button danger" disabled={busy} onClick={() => remove(rule)}>Apagar</button>
                </div>
              ) : null}
            </div>
          )))}
        </div>
      ) : <p className="small muted">Nenhuma regra ainda.</p>}
      {canEdit && rules.length ? (
        <div className="row-actions">
          <button
            type="button" className="button" disabled={busy || !pending}
            onClick={() => run({ action: "apply", month }, (result) => ruledText(result).trim()
              || `Nenhuma linha a conciliar de ${monthLabel(month)} bate com as regras.`)}
          >Aplicar as regras às {pending} linha(s) a conciliar de {monthLabel(month)}</button>
        </div>
      ) : null}
    </details>
  );
}
