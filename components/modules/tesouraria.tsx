"use client";

import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from "react";
import { ClassifiedDialog, classifiedText, ShareDialog, type StatementShare } from "@/components/modules/extrato-link";
import { BatchDialog, ruledText, StatementRulesPanel, type RuledResult, type StatementRule } from "@/components/modules/extrato-lote";
import { LinkLineDialog, linkedText, type StatementLine } from "@/components/modules/extrato-vincular";
import { api, postJson } from "@/lib/client-api";
import { brDate, formatMoney } from "@/lib/resources/types";
import { uploadAttachment } from "@/lib/upload-client";

type Summary = {
  month: string; status: string;
  totals: { income: number; expense: number; transfers: number; entries: number; opening: number; closing: number };
  byGroup: { nature: string; account_group: string; code: string; name: string; total: string; entries: number }[];
  byCenter: { cost_center: string; nature: string; total: string }[];
  contributions: { total: number; count: number };
  capabilities: { close: boolean };
};
type Line = StatementLine;
type StatementCaps = { delete: boolean; reconcile: boolean; launch: boolean; contribution: boolean };
type Account = { code: string; name: string; nature: string; account_group: string; is_parent: boolean; active: boolean };

const thisMonth = () => new Date().toISOString().slice(0, 7);
const plainText = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const monthLabel = (month: string) => month.split("-").reverse().join("/");
/** Em base64 o PDF cresce um terço: 3 MB viram os 4 MB que o servidor aceita. */
const PDF_LIMIT_BYTES = 3_000_000;
const fileToBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
  reader.onerror = () => reject(new Error("Não foi possível ler o arquivo."));
  reader.readAsDataURL(file);
});

/** Caixa mensal: totais, fechamento e envio ao Conselho Fiscal. */
export function TreasuryMonthPanel() {
  const [month, setMonth] = useState(thisMonth());
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api<Summary>(`/api/tesouraria/mes?month=${month}`).then(setData).catch((e: Error) => setError(e.message)), [month]);
  useEffect(() => { void load(); }, [load]);

  function act(action: "close" | "reopen") {
    let notes = "";
    if (action === "close" && !window.confirm("Fechar o mês libera o relatório para o Conselho Fiscal e bloqueia novos lançamentos nesta competência. Continuar?")) return;
    if (action === "reopen") {
      if (!window.confirm("Reabrir o caixa retira o relatório da análise do Conselho Fiscal. Continuar?")) return;
      notes = window.prompt("Motivo da reabertura do caixa:") ?? "";
      if (notes.trim().length < 3) return;
    }
    setBusy(true); setError(""); setMessage("");
    void postJson<{ status: string; pulledReview: boolean }>("/api/tesouraria/mes", { month, action, notes })
      .then(async (result) => {
        await load();
        setMessage(`Caixa de ${monthLabel(month)}: ${result.status.toLowerCase()}.`
          + (action === "close" ? " O relatório está disponível para o Conselho Fiscal." : "")
          + (result.pulledReview ? " O parecer em análise saiu da pauta e ficou no histórico." : ""));
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  const nature = (list: { nature: string; total: string }[], value: string) => list.filter((r) => r.nature === value);

  return (
    <div className="grid">
      {error ? <div className="error" role="alert">{error}</div> : null}
      {message ? <div className="success" role="status">{message}</div> : null}
      <section className="card no-print">
        <div className="filters">
          <label>Mês do caixa<input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></label>
          <p role="status"><strong>{data?.status ?? "—"}</strong></p>
          <button type="button" className="button" onClick={() => window.print()}>⎙ Imprimir</button>
          {data?.capabilities.close ? (
            <div className="row-actions">
              {data.status === "Aberto"
                ? <button type="button" className="button primary" onClick={() => act("close")} disabled={busy}>Fechar o mês e liberar ao Conselho Fiscal</button>
                : <button type="button" className="button" onClick={() => act("reopen")} disabled={busy}>Reabrir o caixa</button>}
            </div>
          ) : null}
        </div>
        {data?.status === "Fechado" ? <p className="notice">Competência fechada e liberada ao Conselho Fiscal: os lançamentos ficam preservados e não podem ser alterados. Reabrir só é possível enquanto o Conselho não decidir.</p> : null}
      </section>
      <div className="grid cards">
        <article className="card kpi"><span className="small">Saldo anterior</span><b>{formatMoney(data?.totals.opening ?? 0)}</b></article>
        <article className="card kpi"><span className="small">Entradas</span><b>{formatMoney(data?.totals.income ?? 0)}</b></article>
        <article className="card kpi"><span className="small">Saídas</span><b>{formatMoney(data?.totals.expense ?? 0)}</b></article>
        <article className="card kpi"><span className="small">Saldo final</span><b>{formatMoney(data?.totals.closing ?? 0)}</b></article>
        <article className="card kpi"><span className="small">Contribuições do mês</span><b>{formatMoney(data?.contributions.total ?? 0)}</b></article>
        <article className="card kpi"><span className="small">Lançamentos</span><b>{data?.totals.entries ?? 0}</b></article>
      </div>
      {["Receita", "Despesa", "Transferência"].map((kind) => (
        <section key={kind} className="card">
          <h3>{kind === "Receita" ? "Receitas" : kind === "Despesa" ? "Despesas" : "Movimentações financeiras"} por conta</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Conta</th><th>Grupo</th><th>Lançamentos</th><th>Total</th></tr></thead>
              <tbody>
                {(data?.byGroup ?? []).filter((r) => r.nature === kind).map((r) => (
                  <tr key={r.code}><td>{r.code} — {r.name}</td><td>{r.account_group}</td><td>{r.entries}</td><td>{formatMoney(r.total)}</td></tr>
                ))}
                {!(data?.byGroup ?? []).some((r) => r.nature === kind) ? <tr><td colSpan={4}>Nenhum lançamento no mês.</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      <section className="card">
        <h3>Por centro de custo</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Centro de custo</th><th>Entradas</th><th>Saídas</th></tr></thead>
            <tbody>
              {[...new Set((data?.byCenter ?? []).map((r) => r.cost_center))].map((center) => (
                <tr key={center}>
                  <td>{center}</td>
                  <td>{formatMoney(nature((data?.byCenter ?? []).filter((r) => r.cost_center === center), "Receita")[0]?.total ?? 0)}</td>
                  <td>{formatMoney(nature((data?.byCenter ?? []).filter((r) => r.cost_center === center), "Despesa")[0]?.total ?? 0)}</td>
                </tr>
              ))}
              {!data?.byCenter.length ? <tr><td colSpan={3}>Nenhum lançamento no mês.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/** Filtros no cabeçalho da tabela do extrato (os números do topo também filtram a situação). */
const SITUATIONS = [["", "Todas"], ["pending", "A conciliar"], ["matched", "Conciliadas"], ["ignored", "Fora"]] as const;
type Situation = (typeof SITUATIONS)[number][0];
const KINDS = [["", "Todos"], ["in", "Entradas"], ["out", "Saídas"]] as const;
type Kind = (typeof KINDS)[number][0];
const LINKS = [["", "Todas"], ["suggested", "Com sugestão"], ["nosuggestion", "Sem lançamento"], ["classified", "Classificadas pelo link"],
  ["unclassified", "Sem classificação"], ["entry", "Com lançamento"], ["contribution", "Com contribuição"]] as const;
type LinkFilter = (typeof LINKS)[number][0];
const labelOf = (list: readonly (readonly [string, string])[], value: string) => list.find(([key]) => key === value)?.[1] ?? "";

/** Extrato bancário importado e conciliação com os lançamentos (e as contribuições), direto por aqui. */
export function TreasuryStatementPanel() {
  const [month, setMonth] = useState(thisMonth());
  const [lines, setLines] = useState<Line[]>([]);
  const [caps, setCaps] = useState<StatementCaps>({ delete: false, reconcile: false, launch: false, contribution: false });
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [situation, setSituation] = useState<Situation>("");
  const [kind, setKind] = useState<Kind>("");
  const [day, setDay] = useState("");
  const [link, setLink] = useState<LinkFilter>("");
  const [picking, setPicking] = useState<Line | null>(null);
  const [rules, setRules] = useState<StatementRule[]>([]);
  const [batch, setBatch] = useState<{ lines: Line[]; skipped: number } | null>(null);
  const [shares, setShares] = useState<StatementShare[]>([]);
  const [sharing, setSharing] = useState(false);
  const [launching, setLaunching] = useState<Line[] | null>(null);

  const load = useCallback(() => api<{ lines: Line[]; rules: StatementRule[]; shares: StatementShare[]; capabilities: StatementCaps }>(`/api/tesouraria/extrato?month=${month}`)
    .then((b) => { setLines(b.lines); setRules(b.rules); setShares(b.shares ?? []); setCaps(b.capabilities); })
    .catch((e: Error) => setError(e.message)), [month]);
  useEffect(() => { void load(); }, [load]);

  // Filtro de cada coluna: dia; busca no histórico (nome, documento, valor e o que a linha concilia);
  // entrada ou saída; situação; e se a conciliação tem sugestão, lançamento ou contribuição.
  const days = useMemo(() => [...new Set(lines.map((l) => l.line_date))].sort(), [lines]);
  const visible = useMemo(() => {
    const terms = plainText(q).split(/\s+/).filter(Boolean);
    return lines.filter((line) => {
      const amount = Number(line.amount_cents);
      const suggested = line.status === "pending" && (line.suggestions ?? []).length > 0;
      if (day && line.line_date !== day) return false;
      if (kind === "in" && amount < 0) return false;
      if (kind === "out" && amount >= 0) return false;
      if (situation && line.status !== situation) return false;
      if (link === "suggested" && !suggested) return false;
      if (link === "nosuggestion" && (line.status !== "pending" || suggested)) return false;
      if (link === "classified" && (line.status !== "pending" || !(line.class_kind || line.class_note))) return false;
      if (link === "unclassified" && (line.status !== "pending" || suggested || line.class_kind || line.class_note)) return false;
      if ((link === "entry" || link === "contribution") && line.linked?.kind !== link) return false;
      if (!terms.length) return true;
      const value = formatMoney(Math.abs(amount));
      const haystack = plainText([
        line.description, line.document, line.filename, brDate(line.line_date), value, value.replace(/\./g, ""), linkedText(line), line.reason,
        line.rule_pattern ? `regra ${line.rule_pattern}` : "", classifiedText(line)
      ].join(" "));
      return terms.every((term) => haystack.includes(term));
    });
  }, [lines, q, day, kind, situation, link]);
  const filtered = Boolean(q.trim() || day || kind || situation || link);
  // Lote: as linhas filtradas que estão a conciliar e não têm lançamento igual (essas vão pela sugestão).
  const batchable = useMemo(() => visible.filter((l) => l.status === "pending" && !(l.suggestions ?? []).length), [visible]);
  const batchSkipped = visible.filter((l) => l.status === "pending" && (l.suggestions ?? []).length).length;
  // Entradas e saídas juntas não vão no mesmo lote (uma conta não serve às duas).
  const batchOneSide = new Set(batchable.map((l) => Number(l.amount_cents) > 0)).size === 1;
  // Classificadas pelo link, a conciliar e sem lançamento igual: com conta (quem pode lançar) ou mensalidade com o
  // trabalhador escolhido (quem pode mexer em Contribuições). A Tesouraria confere e lança.
  const classifiedReady = useMemo(() => lines.filter((l) => l.status === "pending" && !(l.suggestions ?? []).length
    && ((l.class_kind === "account" && caps.launch) || (l.class_kind === "contribution" && Boolean(l.class_worker_id) && caps.contribution))), [lines, caps.launch, caps.contribution]);
  const activeShares = shares.filter((s) => s.active).length;
  const clearFilters = () => { setQ(""); setDay(""); setKind(""); setSituation(""); setLink(""); };

  function removeStatement() {
    const files = [...new Set(lines.map((l) => l.filename))].join(", ");
    const matched = lines.filter((l) => l.status === "matched").length;
    const ignored = lines.filter((l) => l.status === "ignored").length;
    const decided = [matched ? `${matched} conciliada(s)` : "", ignored ? `${ignored} deixada(s) fora` : ""].filter(Boolean).join(" e ");
    if (!window.confirm(
      `Excluir o extrato de ${monthLabel(month)} (${files})?\n\n`
      + `As ${lines.length} linha(s) e o arquivo original saem do sistema${decided ? `, inclusive ${decided}, que perdem essa marcação` : ""}. `
      + "Os lançamentos do caixa não mudam.\n\nDepois você pode importar o extrato de novo."
    )) return;
    setBusy(true); setError(""); setMessage("");
    void api<{ lines: number }>(`/api/tesouraria/extrato?month=${month}`, { method: "DELETE" })
      .then(async (result) => { await load(); setMessage(`Extrato de ${monthLabel(month)} excluído: ${result.lines} linha(s) removida(s). Já pode importar de novo.`); })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const format = /\.ofx$/i.test(file.name) ? "OFX" : /\.pdf$/i.test(file.name) ? "PDF" : "CSV";
      if (format === "PDF" && file.size > PDF_LIMIT_BYTES) throw new Error("O PDF passa de 3 MB. Importe este mês em OFX ou CSV.");
      const content = format === "PDF" ? await fileToBase64(file) : await file.text();
      const result = await postJson<{ id: string; imported: number; repeated: number; outside: number; ruled: RuledResult | null }>("/api/tesouraria/extrato", {
        reference_month: month, filename: file.name, format, content
      });
      // O arquivo original fica guardado como anexo do extrato importado.
      const original = format === "PDF"
        ? new File([file], file.name, { type: "application/pdf" })
        : new File([content], file.name, { type: format === "OFX" ? "application/x-ofx" : "text/csv" });
      const kept = await uploadAttachment(original, "bank_statement", result.id, undefined, "statement").then(() => true).catch(() => false);
      await load();
      setMessage(`${result.imported} linha(s) importada(s); ${result.repeated} repetida(s) foram ignoradas${result.outside ? `; ${result.outside} fora do mês` : ""}.${ruledText(result.ruled)}${kept ? "" : " O arquivo original não pôde ser anexado."}`);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function decide(line: Line, action: "match" | "undo", entryId?: string) {
    if (action === "undo" && line.status === "matched" && !window.confirm(
      `Desfazer a conciliação desta linha (${brDate(line.line_date)} · ${formatMoney(Math.abs(Number(line.amount_cents)))})?\n\n`
      + `Ela volta para “A conciliar”. ${line.linked?.kind === "contribution"
        ? "A contribuição continua registrada como recebida em Contribuições."
        : "O lançamento continua em Lançamentos; se ele não deveria existir, arquive-o lá."}`
    )) return;
    setBusy(true); setError(""); setMessage("");
    void postJson("/api/tesouraria/conciliacao", { line_id: line.id, action, entry_id: entryId })
      .then(async () => { await load(); setMessage(action === "undo" ? "Conciliação desfeita: a linha voltou para “A conciliar”." : "Conciliação atualizada."); })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  const count = (status: string) => lines.filter((l) => l.status === status).length;

  return (
    <div className="grid">
      {error ? <div className="error" role="alert">{error}</div> : null}
      {message ? <div className="success" role="status">{message}</div> : null}
      <section className="card no-print">
        <div className="filters">
          <label>Mês<input type="month" value={month} onChange={(e) => { setMonth(e.target.value); setDay(""); }} /></label>
          <label>Importar extrato (OFX, CSV ou PDF)<input type="file" accept=".ofx,.csv,.pdf,text/csv,application/pdf" onChange={(e) => void importFile(e)} disabled={busy} /></label>
          <button type="button" className="button" onClick={() => window.print()}>⎙ Imprimir</button>
          {caps.reconcile && lines.length ? (
            <button type="button" className="button" onClick={() => { setMessage(""); setSharing(true); }}>🔗 Link para classificar{activeShares ? ` (${activeShares} ativo${activeShares === 1 ? "" : "s"})` : ""}</button>
          ) : null}
          {caps.delete && lines.length ? <button type="button" className="button danger" onClick={removeStatement} disabled={busy}>🗑 Excluir extrato</button> : null}
        </div>
        <p className="small muted">
          Linhas repetidas (mesmo dia, valor e histórico) não entram duas vezes. A conciliação sugere lançamentos do banco com o mesmo valor, até cinco dias de diferença.
          {caps.reconcile ? " Em “Vincular…” você escolhe outro lançamento, lança a receita ou despesa ali mesmo ou liga o Pix à contribuição do trabalhador." : ""}
        </p>
      </section>
      {rules.length || caps.launch ? (
        <StatementRulesPanel
          rules={rules} month={month} pending={count("pending")} canEdit={caps.launch}
          onDone={(text) => { setError(""); setMessage(text); void load(); }} onError={(text) => { setMessage(""); setError(text); }}
        />
      ) : null}
      {/* Os números também filtram a tabela: toque em "A conciliar" para ver só as pendentes; de novo, volta a todas. */}
      <div className="grid cards os-filter-cards" role="group" aria-label="Filtrar por situação">
        {([["", "Linhas do mês", lines.length], ["pending", "A conciliar", count("pending")], ["matched", "Conciliadas", count("matched")],
          ["ignored", "Fora da conciliação", count("ignored")]] as const).map(([key, label, total]) => (
          <button key={label} type="button" className="card kpi" aria-pressed={situation === key} onClick={() => setSituation(situation === key ? "" : key)}>
            <span className="small">{label}</span><b>{total}</b>
          </button>
        ))}
      </div>
      <section className="card">
        <div className="statement-count no-print">
          <span className="small muted" role="status">{filtered ? `${visible.length} de ${lines.length} linha(s)` : `${lines.length} linha(s)`}</span>
          {filtered ? <button type="button" className="button" onClick={clearFilters}>Limpar filtro</button> : null}
          {classifiedReady.length ? (
            <button type="button" className="button primary" disabled={busy} onClick={() => { setMessage(""); setLaunching(classifiedReady); }}>
              Lançar as classificadas ({classifiedReady.length})
            </button>
          ) : null}
          {filtered && caps.launch && batchable.length && batchOneSide ? (
            <button type="button" className="button primary" disabled={busy} onClick={() => { setMessage(""); setBatch({ lines: batchable, skipped: batchSkipped }); }}>
              {batchable.length === 1 ? "Lançar em lote (1)" : `Lançar as ${batchable.length} em lote`}
            </button>
          ) : null}
        </div>
        {filtered ? (
          <p className="small print-only">
            Filtro: {[day ? `dia ${brDate(day)}` : "", q.trim() ? `busca “${q.trim()}”` : "", kind ? labelOf(KINDS, kind).toLowerCase() : "",
              situation ? labelOf(SITUATIONS, situation).toLowerCase() : "", link ? labelOf(LINKS, link).toLowerCase() : ""].filter(Boolean).join(" · ")} — {visible.length} de {lines.length} linha(s)
          </p>
        ) : null}
        <div className="table-wrap">
          <table className="statement-table">
            <thead>
              <tr>
                <th data-title="Data">Data
                  <select className="th-filter" aria-label="Filtrar por dia" value={day} onChange={(e) => setDay(e.target.value)}>
                    <option value="">Todas</option>
                    {days.map((d) => <option key={d} value={d}>{brDate(d)}</option>)}
                  </select>
                </th>
                <th data-title="Histórico">Histórico
                  <input className="th-filter" type="search" aria-label="Buscar no histórico" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Nome, histórico, documento ou valor" />
                </th>
                <th data-title="Valor">Valor
                  <select className="th-filter" aria-label="Filtrar entradas ou saídas" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
                    {KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </th>
                <th data-title="Situação">Situação
                  <select className="th-filter" aria-label="Filtrar por situação" value={situation} onChange={(e) => setSituation(e.target.value as Situation)}>
                    {SITUATIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </th>
                <th data-title="Conciliação" className="no-print">Conciliação
                  <select className="th-filter" aria-label="Filtrar pela conciliação" value={link} onChange={(e) => setLink(e.target.value as LinkFilter)}>
                    {LINKS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((line) => (
                <tr key={line.id}>
                  <td>{brDate(line.line_date)}</td>
                  <td>{line.description}<br /><span className="small muted">{line.filename}{line.document ? ` · ${line.document}` : ""}</span></td>
                  <td>{formatMoney(Math.abs(Number(line.amount_cents)))}<br /><span className="small">{Number(line.amount_cents) < 0 ? "saída" : "entrada"}</span></td>
                  <td>
                    {line.status === "matched" ? "Conciliada" : line.status === "ignored" ? `Fora: ${line.reason}` : "A conciliar"}
                    {line.status === "matched" && line.linked ? <><br /><span className="small muted">com {linkedText(line)}{line.rule_pattern ? ` · pela regra “${line.rule_pattern}”` : ""}</span></> : null}
                  </td>
                  <td className="no-print">
                    {line.status === "pending" && (line.class_kind || line.class_note) ? (
                      <span className="small statement-class">Classificada por {line.classified_name || "link"}: {classifiedText(line)}</span>
                    ) : null}
                    {!caps.reconcile ? (
                      line.status === "pending" && !(line.suggestions ?? []).length ? <span className="small muted">Sem lançamento equivalente</span> : null
                    ) : line.status === "pending" ? (
                      <div className="row-actions">
                        {(line.suggestions ?? []).slice(0, 2).map((s) => (
                          <button key={s.id} type="button" className="button" disabled={busy} onClick={() => decide(line, "match", s.id)}>
                            Conciliar com {brDate(s.entry_date)} — {s.description.slice(0, 30)}
                          </button>
                        ))}
                        {!(line.suggestions ?? []).length ? <span className="small muted">Sem lançamento equivalente</span> : null}
                        <button type="button" className="button primary" disabled={busy} onClick={() => { setMessage(""); setPicking(line); }}>Vincular…</button>
                      </div>
                    ) : <button type="button" className="button" disabled={busy} onClick={() => decide(line, "undo")}>Desfazer</button>}
                  </td>
                </tr>
              ))}
              {!lines.length ? <tr><td colSpan={5}>Nenhuma linha importada para o mês.</td></tr> : null}
              {lines.length && !visible.length ? <tr><td colSpan={5}>Nenhuma linha com este filtro.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>
      {sharing ? <ShareDialog month={month} shares={shares} onClose={() => setSharing(false)} onChanged={() => void load()} /> : null}
      {launching ? (
        <ClassifiedDialog
          lines={launching} onClose={() => setLaunching(null)}
          onDone={(text) => { setLaunching(null); setError(""); setMessage(text); void load(); }}
        />
      ) : null}
      {batch ? (
        <BatchDialog
          lines={batch.lines} skipped={batch.skipped} search={q} rules={rules} onClose={() => setBatch(null)}
          onDone={(text) => { setBatch(null); setError(""); setMessage(text); void load(); }}
        />
      ) : null}
      {picking ? (
        <LinkLineDialog
          key={picking.id} line={picking} onClose={() => setPicking(null)}
          onDone={(text) => { setPicking(null); setError(""); setMessage(text); void load(); }}
        />
      ) : null}
    </div>
  );
}

/** Plano de contas do mock (consulta). */
export function TreasuryAccountsPanel() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [error, setError] = useState("");
  useEffect(() => { void api<{ accounts: Account[] }>("/api/tesouraria/contas").then((b) => setAccounts(b.accounts)).catch((e: Error) => setError(e.message)); }, []);
  return (
    <div className="grid">
      {error ? <div className="error" role="alert">{error}</div> : null}
      <section className="card">
        <div className="toolbar"><h3>Plano de contas</h3><button type="button" className="button no-print" onClick={() => window.print()}>⎙ Imprimir</button></div>
        <div className="table-wrap">
          <table data-grid="">
            <thead><tr><th>Código</th><th>Conta</th><th>Natureza</th><th>Grupo</th><th>Recebe lançamento</th></tr></thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.code} style={a.is_parent ? { fontWeight: 700 } : undefined}>
                  <td>{a.code}</td><td>{a.name}</td><td>{a.nature}</td><td>{a.account_group}</td><td>{a.is_parent ? "Não (sintética)" : "Sim"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/** Relatório anual da Tesouraria. */
export function TreasuryReportPanel() {
  const [year, setYear] = useState(String(new Date().getFullYear()));
  const [report, setReport] = useState<{ months: { month: string; income: string; expense: string }[]; groups: { nature: string; account_group: string; total: string }[] } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { void api<typeof report>(`/api/tesouraria/relatorio?year=${year}`).then(setReport).catch((e: Error) => setError(e.message)); }, [year]);
  const income = report?.months.reduce((s, m) => s + Number(m.income), 0) ?? 0;
  const expense = report?.months.reduce((s, m) => s + Number(m.expense), 0) ?? 0;
  return (
    <div className="grid">
      {error ? <div className="error" role="alert">{error}</div> : null}
      <div className="filters no-print">
        <label>Ano<input type="number" min={1900} max={2199} value={year} onChange={(e) => setYear(e.target.value)} /></label>
        <button type="button" className="button" onClick={() => window.print()}>⎙ Imprimir relatório</button>
      </div>
      <div className="grid cards">
        <article className="card kpi"><span className="small">Entradas no ano</span><b>{formatMoney(income)}</b></article>
        <article className="card kpi"><span className="small">Saídas no ano</span><b>{formatMoney(expense)}</b></article>
        <article className="card kpi"><span className="small">Resultado</span><b>{formatMoney(income - expense)}</b></article>
      </div>
      <section className="card">
        <h3>Por mês</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Mês</th><th>Entradas</th><th>Saídas</th><th>Resultado</th></tr></thead>
            <tbody>
              {(report?.months ?? []).map((m) => (
                <tr key={m.month}><td>{monthLabel(m.month)}</td><td>{formatMoney(m.income)}</td><td>{formatMoney(m.expense)}</td><td>{formatMoney(Number(m.income) - Number(m.expense))}</td></tr>
              ))}
              {!report?.months.length ? <tr><td colSpan={4}>Nenhum lançamento no ano.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>
      <section className="card">
        <h3>Por grupo do plano de contas</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Natureza</th><th>Grupo</th><th>Total</th></tr></thead>
            <tbody>
              {(report?.groups ?? []).map((g) => <tr key={`${g.nature}-${g.account_group}`}><td>{g.nature}</td><td>{g.account_group}</td><td>{formatMoney(g.total)}</td></tr>)}
              {!report?.groups.length ? <tr><td colSpan={3}>Nenhum lançamento no ano.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
