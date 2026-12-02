"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { StatementLine } from "@/components/modules/extrato-vincular";
import { postJson } from "@/lib/client-api";
import { COST_CENTERS } from "@/lib/resources/defs/tesouraria";
import { brDate, formatMoney } from "@/lib/resources/types";

/**
 * Link para classificar o extrato (lib/treasury-share.ts): a Tesouraria gera o link do mês com senha, manda ao
 * administrativo, que escolhe a conta de cada linha a conciliar; aqui a Tesouraria confere e lança as classificadas.
 */

export type StatementShare = {
  id: string; recipient: string; expires_at: string; revoked_at: string | null; revoke_reason: string; created_at: string;
  active: boolean; classified: number;
};
type Created = { id: string; url: string; pin: string; expires_at: string };

const monthLabel = (month: string) => month.split("-").reverse().join("/");
const dateTime = (iso: string) => new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "America/Manaus" }).format(new Date(iso));
const DEFAULT_CENTER = "Institucional / Administração";

/** Texto da classificação feita pelo link (tabela, busca e conferência). */
export function classifiedText(line: StatementLine) {
  if (!line.class_kind && !line.class_note) return "";
  const what = line.class_kind === "contribution" ? "mensalidade de trabalhador"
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
    ? `Olá! Este é o link para classificar o extrato de ${monthLabel(month)} do Lar da Bênção: ${created.url}\nPara cada movimento, escolha a conta do plano de contas e escreva o que é. A senha vai em outra mensagem.`
    : "";

  return (
    <Dialog title={`Link para classificar o extrato de ${monthLabel(month)}`} onClose={onClose}>
      <p className="small muted">
        Quem receber o link (por exemplo, o administrativo) vê só as linhas a conciliar deste mês que ainda não têm lançamento
        e escolhe a conta de cada uma. Nada é lançado: as linhas aparecem aqui como “Classificada” e você confere e lança.
        O link vale 7 dias e pede a senha de 6 números; 5 senhas erradas cancelam o link.
      </p>
      {error ? <div className="error" role="alert">{error}</div> : null}
      {created ? (
        <div className="statement-share-created">
          <label>Link<input readOnly value={created.url} onFocus={(e) => e.currentTarget.select()} /></label>
          <div className="row-actions">
            <CopyButton text={created.url} label="Copiar link" />
            <a className="button primary" href={`https://wa.me/?text=${encodeURIComponent(linkMessage)}`} target="_blank" rel="noopener noreferrer">Mandar o link no WhatsApp</a>
          </div>
          <div className="statement-share-pin">
            <span className="small muted">Senha</span>
            <b>{created.pin}</b>
          </div>
          <div className="row-actions">
            <CopyButton text={created.pin} label="Copiar senha" />
            <a className="button" href={`https://wa.me/?text=${encodeURIComponent(`Senha do link do extrato: ${created.pin}`)}`} target="_blank" rel="noopener noreferrer">Mandar a senha no WhatsApp</a>
          </div>
          <p className="notice">Anote ou mande a senha agora: ela não aparece de novo. Mande a senha numa mensagem separada do link. Vale até {dateTime(created.expires_at)}.</p>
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

/** Conferir e lançar as linhas classificadas com conta: um centro de custo por conta; cada linha vira o seu lançamento. */
export function ClassifiedDialog({ lines, onClose, onDone }: { lines: StatementLine[]; onClose: () => void; onDone: (message: string) => void }) {
  const groups = useMemo(() => {
    const map = new Map<string, StatementLine[]>();
    for (const line of lines) map.set(line.class_account_code ?? "", [...(map.get(line.class_account_code ?? "") ?? []), line]);
    return [...map.entries()];
  }, [lines]);
  const [centers, setCenters] = useState<Record<string, string>>(() => Object.fromEntries(groups.map(([code]) => [code, DEFAULT_CENTER])));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const total = lines.reduce((sum, l) => sum + Math.abs(Number(l.amount_cents)), 0);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError("");
    void postJson<{ launched: number; total_cents: number }>("/api/tesouraria/conciliacao", { action: "classified", line_ids: lines.map((l) => l.id), centers })
      .then((result) => onDone(`${result.launched} ${result.launched === 1 ? "linha lançada e conciliada" : "linhas lançadas e conciliadas"} com as contas classificadas (${formatMoney(result.total_cents)}).`))
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  return (
    <Dialog title={`Lançar as classificadas — ${lines.length} linha(s)`} onClose={onClose}>
      <p className="small muted">
        Cada linha vira um lançamento com a sua data, valor e documento, origem Banco, na conta escolhida pelo link, já conciliado.
        A observação de quem classificou entra na descrição. Confira e escolha o centro de custo de cada conta. Total {formatMoney(total)}.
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
        <div className="row-actions">
          <button type="submit" className="button primary" disabled={busy}>Lançar {lines.length === 1 ? "e conciliar" : `as ${lines.length} e conciliar`}</button>
        </div>
      </form>
    </Dialog>
  );
}
