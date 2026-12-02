"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { StatementLine } from "@/components/modules/extrato-vincular";
import { postJson } from "@/lib/client-api";
import { COST_CENTERS } from "@/lib/resources/defs/tesouraria";
import { brDate, formatMoney } from "@/lib/resources/types";

/**
 * Link para classificar o extrato (lib/treasury-share.ts): a Tesouraria gera o link do mês (sem senha), manda ao
 * administrativo, que escolhe a conta de cada linha a conciliar; aqui a Tesouraria confere e lança as classificadas.
 */

export type StatementShare = {
  id: string; recipient: string; expires_at: string; revoked_at: string | null; revoke_reason: string; created_at: string;
  active: boolean; classified: number;
};
type Created = { id: string; url: string; expires_at: string };

const monthLabel = (month: string) => month.split("-").reverse().join("/");
const dateTime = (iso: string) => new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "America/Manaus" }).format(new Date(iso));
const DEFAULT_CENTER = "Institucional / Administração";

/** Texto da mensalidade classificada pelo link: de quem e de que mês (ou que falta escolher o trabalhador). */
const contributionText = (line: StatementLine) => (line.class_worker_name
  ? `mensalidade de ${line.class_worker_name} (${monthLabel(line.class_month ?? "")})`
  : "mensalidade de trabalhador (sem o trabalhador)");

/** Texto da classificação feita pelo link (tabela, busca e conferência). */
export function classifiedText(line: StatementLine) {
  if (!line.class_kind && !line.class_note) return "";
  const what = line.class_kind === "contribution" ? contributionText(line)
    : line.class_kind === "account" ? `${line.class_account_code} — ${line.class_account_name ?? ""}` : "sem conta";
  return `${what}${line.class_note ? ` · “${line.class_note}”` : ""}`;
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  return (
    <dialog
      ref={ref} className="statement-dialog" aria-label={title} onClose={onClose}
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <button type="button" className="button" onClick={() => ref.current?.close()} aria-label="Fechar">✕</button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button" className="button"
      onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 2000); }).catch(() => undefined)}
    >{copied ? "Copiado ✓" : label}</button>
  );
}

/** Gerar, mandar e cancelar o link do mês para classificar o extrato. */
export function ShareDialog({ month, shares, onClose, onChanged }: {
  month: string; shares: StatementShare[]; onClose: () => void; onChanged: () => void;
}) {
  const [created, setCreated] = useState<Created | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const recipient = String(new FormData(event.currentTarget).get("recipient") ?? "").trim();
    setBusy(true); setError("");
    void postJson<Created>("/api/tesouraria/extrato-link", { action: "create", month, recipient })
      .then((result) => { setCreated(result); onChanged(); })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  function revoke(share: StatementShare) {
    if (!window.confirm(`Cancelar o link de ${share.recipient}? Ele para de abrir na hora. As classificações já feitas continuam.`)) return;
    setBusy(true); setError("");
    void postJson("/api/tesouraria/extrato-link", { action: "revoke", id: share.id })
      .then(() => onChanged())
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  const linkMessage = created
    ? `Olá! Este é o link para classificar o extrato de ${monthLabel(month)} do Lar da Bênção: ${created.url}\nPara cada movimento, escolha a conta do plano de contas e escreva o que é.`
    : "";

  return (
    <Dialog title={`Link para classificar o extrato de ${monthLabel(month)}`} onClose={onClose}>
      <p className="small muted">
        Quem receber o link (por exemplo, o administrativo) vê só as linhas a conciliar deste mês que ainda não têm lançamento
        e escolhe a conta de cada uma. Nada é lançado: as linhas aparecem aqui como “Classificada” e você confere e lança.
        O link abre direto, sem senha: mande só para quem vai classificar. Vale 7 dias e você pode cancelar quando quiser.
      </p>
      {error ? <div className="error" role="alert">{error}</div> : null}
      {created ? (
        <div className="statement-share-created">
          <label>Link<input readOnly value={created.url} onFocus={(e) => e.currentTarget.select()} /></label>
          <div className="row-actions">
            <CopyButton text={created.url} label="Copiar link" />
            <a className="button primary" href={`https://wa.me/?text=${encodeURIComponent(linkMessage)}`} target="_blank" rel="noopener noreferrer">Mandar o link no WhatsApp</a>
          </div>
          <p className="notice">Copie ou mande o link agora: ele não aparece de novo. Vale até {dateTime(created.expires_at)}.</p>
        </div>
      ) : (
        <form className="form-stack" onSubmit={create}>
          <label>Nome de quem vai classificar *<input name="recipient" required minLength={2} maxLength={80} defaultValue="Administrativo" /></label>
          <div className="row-actions"><button type="submit" className="button primary" disabled={busy}>Gerar link (vale 7 dias)</button></div>
        </form>
      )}
      {shares.length ? (
        <div className="quick-list">
          {shares.map((share) => (
            <div key={share.id} className="quick-item">
              <span>
                <b>{share.recipient}</b>
                <small>
                  {share.active ? `vale até ${dateTime(share.expires_at)}` : share.revoked_at ? `cancelado${share.revoke_reason ? ` (${share.revoke_reason})` : ""}` : "vencido"}
                  {` · ${share.classified} linha(s) classificada(s)`} · gerado em {dateTime(share.created_at)}
                </small>
              </span>
              {share.active ? <button type="button" className="button danger" disabled={busy} onClick={() => revoke(share)}>Cancelar link</button> : null}
            </div>
          ))}
        </div>
      ) : null}
    </Dialog>
  );
}

const sumOf = (list: StatementLine[]) => list.reduce((sum, l) => sum + Math.abs(Number(l.amount_cents)), 0);

/**
 * Conferir e lançar as linhas classificadas: com conta, um centro de custo por conta e cada linha vira o seu
 * lançamento; mensalidade com o trabalhador, o recebimento entra na contribuição dele (tela Contribuições).
 */
export function ClassifiedDialog({ lines, onClose, onDone }: { lines: StatementLine[]; onClose: () => void; onDone: (message: string) => void }) {
  const monthly = useMemo(() => lines.filter((l) => l.class_kind === "contribution"), [lines]);
  const groups = useMemo(() => {
    const map = new Map<string, StatementLine[]>();
    for (const line of lines) {
      if (line.class_kind !== "account") continue;
      map.set(line.class_account_code ?? "", [...(map.get(line.class_account_code ?? "") ?? []), line]);
    }
    return [...map.entries()];
  }, [lines]);
  const [centers, setCenters] = useState<Record<string, string>>(() => Object.fromEntries(groups.map(([code]) => [code, DEFAULT_CENTER])));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const total = sumOf(lines);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError("");
    void postJson<{ launched: number; contributions: number; total_cents: number }>("/api/tesouraria/conciliacao", { action: "classified", line_ids: lines.map((l) => l.id), centers })
      .then((result) => {
        const entries = result.launched - result.contributions;
        const parts = [
          entries ? `${entries} ${entries === 1 ? "linha lançada" : "linhas lançadas"} nas contas classificadas` : "",
          result.contributions ? `${result.contributions} ${result.contributions === 1 ? "mensalidade registrada" : "mensalidades registradas"} na contribuição do trabalhador` : ""
        ].filter(Boolean);
        onDone(`${parts.join(" e ")}, já ${result.launched === 1 ? "conciliada" : "conciliadas"} (${formatMoney(result.total_cents)}).`.replace(/^./, (c) => c.toUpperCase()));
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  return (
    <Dialog title={`Lançar as classificadas — ${lines.length} linha(s)`} onClose={onClose}>
      <p className="small muted">
        {groups.length ? "Cada linha com conta vira um lançamento com a sua data, valor e documento, origem Banco, na conta escolhida pelo link, já conciliado. A observação de quem classificou entra na descrição. Confira e escolha o centro de custo de cada conta. " : ""}
        {monthly.length ? "Cada mensalidade entra como recebida na contribuição do trabalhador, no mês escolhido (tela Contribuições), com a data e o valor da linha, já conciliada. " : ""}
        Total {formatMoney(total)}.
      </p>
      {error ? <div className="error" role="alert">{error}</div> : null}
      <form className="form-stack" onSubmit={submit}>
        {groups.map(([code, list]) => (
          <fieldset key={code} className="statement-class-group">
            <legend>{code} — {list[0].class_account_name} · {list.length} linha(s) · {formatMoney(list.reduce((sum, l) => sum + Math.abs(Number(l.amount_cents)), 0))}</legend>
            <ul className="statement-batch-list">
              {list.slice(0, 4).map((l) => (
                <li key={l.id}>
                  <span>{brDate(l.line_date)} · {l.description}{l.class_note ? <em> — “{l.class_note}”</em> : null}</span>
                  <span>{formatMoney(Math.abs(Number(l.amount_cents)))}</span>
                </li>
              ))}
              {list.length > 4 ? <li className="muted">e mais {list.length - 4} linha(s)</li> : null}
            </ul>
            <label>Centro de custo *
              <select required value={centers[code] ?? ""} onChange={(e) => setCenters((current) => ({ ...current, [code]: e.target.value }))}>
                <option value="">Selecione</option>
                {COST_CENTERS.map((c) => <option key={c}>{c}</option>)}
              </select>
            </label>
          </fieldset>
        ))}
        {monthly.length ? (
          <fieldset className="statement-class-group">
            <legend>Mensalidade de trabalhador · {monthly.length} linha(s) · {formatMoney(sumOf(monthly))}</legend>
            <ul className="statement-batch-list">
              {monthly.map((l) => (
                <li key={l.id}>
                  <span>{brDate(l.line_date)} · <b>{l.class_worker_name}</b> ({monthLabel(l.class_month ?? "")}) · {l.description}{l.class_note ? <em> — “{l.class_note}”</em> : null}</span>
                  <span>{formatMoney(Math.abs(Number(l.amount_cents)))}</span>
                </li>
              ))}
            </ul>
          </fieldset>
        ) : null}
        <div className="row-actions">
          <button type="submit" className="button primary" disabled={busy}>Lançar {lines.length === 1 ? "e conciliar" : `as ${lines.length} e conciliar`}</button>
        </div>
      </form>
    </Dialog>
  );
}
