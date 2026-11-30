"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useShowMore } from "@/components/show-more";
import { readFicha, WorkerFichaForm, type FichaValues, type Option } from "@/components/worker-ficha-form";
import { formatMoney } from "@/lib/resources/types";
import { workerStatusLabel, workerStatusTone, type WorkerStatus } from "@/lib/worker-constants";

type WorkerRow = {
  id: string; full_name: string; scale_name: string | null; phone: string | null; status: WorkerStatus; functions: string[];
  departments: string[]; origin_department: string | null; requested_at: string; version: number;
  contribution_cents: string | number | null; contribution_due_day: number | null;
};

function contributionLabel(cents: string | number | null | undefined, day: number | null | undefined) {
  const value = Number(cents);
  if (!value) return "—";
  return `${formatMoney(value)}${day ? ` · Dia ${String(day).padStart(2, "0")}` : ""}`;
}
type WorkerDetail = FichaValues & { id: string; status: WorkerStatus; version: number };

export function WorkersClient({ departments, originOptions, updateScope, canEditFicha }: {
  departments: Option[]; originOptions: Option[]; updateScope: string[] | null; canDecide: boolean; canEditFicha: boolean;
}) {
  const [workers, setWorkers] = useState<WorkerRow[]>([]);
  const [status, setStatus] = useState("");
  const [department, setDepartment] = useState("");
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<WorkerDetail | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const focus = useRef<HTMLElement>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  /** Nome na escala gravando (ou gravado) direto na lista, por ficha. */
  const [nameStatus, setNameStatus] = useState<Record<string, "saving" | "saved" | "error">>({});
  const label = (key: string) => departments.find((d) => d.key === key)?.label ?? key;
  const canEdit = (w: WorkerRow) => updateScope === null || w.departments.some((d) => updateScope.includes(d));

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (department) params.set("department", department);
    const response = await fetch(`/api/workers?${params}`, { cache: "no-store" });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    setWorkers(body.workers);
  }, [status, department]);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  const showing = creating ? "new" : editing?.id ?? openId ?? "";
  useEffect(() => { if (showing) focus.current?.scrollIntoView({ behavior: "smooth", block: "start" }); }, [showing]);

  async function send(url: string, method: string, payload: unknown) {
    const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body;
  }

  async function run(work: () => Promise<string>) {
    setBusy(true); setError(""); setMessage("");
    try { setMessage(await work()); await load(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Falha ao salvar."); }
    finally { setBusy(false); }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const origin = String(new FormData(form).get("origin_department") ?? "");
    void run(async () => {
      await send("/api/workers", "POST", { ...readFicha(form), origin_department: origin || undefined });
      setCreating(false);
      return "Ficha enviada. O trabalhador fica PENDENTE — AGUARDANDO DIRETORIA e não pode ser escalado antes da aprovação.";
    });
  }

  async function openEdit(id: string) {
    setError("");
    const response = await fetch(`/api/workers/${id}`, { cache: "no-store" });
    const body = await response.json();
    if (!response.ok) { setError(body.error); return; }
    setCreating(false);
    setOpenId(null);
    setEditing(body.worker);
  }

  function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    const form = event.currentTarget;
    void run(async () => {
      const body = await send(`/api/workers/${editing.id}`, "PATCH", { ...readFicha(form), version: editing.version });
      setEditing(null);
      if (body.approved && body.linkedExisting) return "Ficha salva e aprovada. Ela foi vinculada ao acesso que este CPF já possui. O login e o perfil permanecem os mesmos.";
      if (body.approved) return "Ficha salva e aprovada. O trabalhador fica ativo.";
      return "Ficha atualizada.";
    });
  }

  /** Grava o nome na escala ao sair do campo (ou Enter). Em branco volta ao automático. */
  async function saveScaleName(worker: WorkerRow, input: HTMLInputElement) {
    const value = input.value.trim().replace(/\s+/g, " ");
    if (value === (worker.scale_name ?? "")) { input.value = worker.scale_name ?? ""; return; }
    setNameStatus((current) => ({ ...current, [worker.id]: "saving" }));
    setError("");
    try {
      const body = await send(`/api/workers/${worker.id}/nome-escala`, "PATCH", { scale_name: value, version: worker.version });
      setWorkers((list) => list.map((w) => (w.id === worker.id ? { ...w, scale_name: body.scale_name, version: body.version } : w)));
      setNameStatus((current) => ({ ...current, [worker.id]: "saved" }));
    } catch (caught) {
      input.value = worker.scale_name ?? "";
      setNameStatus((current) => ({ ...current, [worker.id]: "error" }));
      setError(caught instanceof Error ? caught.message : "Falha ao gravar o nome na escala.");
    }
  }

  function remove(worker: WorkerRow) {
    if (!window.confirm(`Excluir a ficha de ${worker.full_name}? O acesso ao sistema, se já existir, continua e só perde o vínculo com esta ficha.`)) return;
    void run(async () => {
      await send(`/api/workers/${worker.id}`, "DELETE", {});
      if (editing?.id === worker.id) setEditing(null);
      setOpenId(null);
      return "Ficha excluída.";
    });
  }

  function setActive(worker: WorkerRow, active: boolean) {
    if (!active && !window.confirm(`Afastar ${worker.full_name}? Ele deixa de aparecer nas escalas.`)) return;
    void run(async () => {
      const detail = await (await fetch(`/api/workers/${worker.id}`, { cache: "no-store" })).json();
      const w = detail.worker as WorkerDetail;
      await send(`/api/workers/${worker.id}`, "PATCH", {
        ...w, email: w.email ?? "", phone: w.phone ?? "", birth_date: w.birth_date?.slice(0, 10) ?? "",
        naturality: w.naturality ?? "", marital_status: w.marital_status ?? "", profession: w.profession ?? "",
        address: w.address ?? "", filled_date: w.filled_date?.slice(0, 10) ?? "", active, version: w.version
      });
      return active ? "Trabalhador reativado." : "Trabalhador afastado.";
    });
  }

  const current = workers.find((w) => w.id === openId) ?? null;
  const term = search.trim().toLocaleLowerCase("pt-BR");
  const visible = workers.filter((w) => !term || [w.full_name, w.scale_name ?? "", ...w.departments.map(label), ...w.functions].join(" ").toLocaleLowerCase("pt-BR").includes(term));
  const more = useShowMore(visible.length, `${term}|${status}|${department}`);
  const editNotice = editing?.status === "pending" || editing?.status === "rejected"
    ? "Esta ficha ainda não está aprovada. Ao salvar, ela é aprovada e o trabalhador fica ativo."
    : editing?.status === "active" || editing?.status === "inactive"
      ? "Ficha aprovada: você pode corrigir os dados. Ao salvar, ela continua aprovada."
      : undefined;

  return (
    <div className="grid">
      {error ? <div className="error" role="alert">{error}</div> : null}
      {message ? <div className="success" role="status">{message}</div> : null}
      {creating ? (
        <section className="card" ref={focus}>
          <WorkerFichaForm title="Nova ficha de trabalhador" departments={departments} originOptions={originOptions} busy={busy} submitLabel="Enviar para aprovação" onSubmit={create} onCancel={() => setCreating(false)}
            notice="Ao salvar, o trabalhador ficará PENDENTE — AGUARDANDO DIRETORIA. Ele não poderá ser escalado nem considerado ativo antes da aprovação." />
        </section>
      ) : null}
      {editing ? (
        <section className="card" ref={focus}>
          <WorkerFichaForm key={editing.id} title={`Editar ficha — ${editing.full_name}`} departments={departments} initial={editing} busy={busy} notice={editNotice}
            submitLabel="Salvar ficha" onSubmit={update} onCancel={() => setEditing(null)} />
        </section>
      ) : null}
      {current && !editing && !creating ? (
        <section className="card" ref={focus} aria-label={`Ficha de ${current.full_name}`}>
          <div className="toolbar">
            <h2>{current.full_name}</h2>
            <span className={`status ${workerStatusTone[current.status]}`}>{workerStatusLabel[current.status]}</span>
          </div>
          <dl className="details-list">
            <div><dt>Nome na escala</dt><dd>{current.scale_name || "—"}</dd></div>
            <div><dt>Telefone</dt><dd>{current.phone || "—"}</dd></div>
            <div><dt>Departamentos</dt><dd>{current.departments.map(label).join(", ") || "—"}</dd></div>
            <div><dt>Solicitante</dt><dd>{current.origin_department ? label(current.origin_department) : "—"}</dd></div>
            <div><dt>Funções (Doutrina)</dt><dd>{current.functions.join(", ") || "—"}</dd></div>
            <div><dt>Contribuição</dt><dd>{contributionLabel(current.contribution_cents, current.contribution_due_day)}</dd></div>
          </dl>
          <div className="row-actions" style={{ marginTop: 12 }}>
            {canEditFicha ? <button className="button primary" disabled={busy} onClick={() => void openEdit(current.id)}>Editar ficha</button> : null}
            {current.status === "active" || current.status === "inactive" ? <Link className="button" href={`/sistema/trabalhadores/${current.id}/ficha`}>⎙ Imprimir ficha</Link> : null}
            {canEdit(current) && current.status === "active" ? <button className="button danger" disabled={busy} onClick={() => setActive(current, false)}>Afastar</button> : null}
            {canEdit(current) && current.status === "inactive" ? <button className="button" disabled={busy} onClick={() => setActive(current, true)}>Reativar</button> : null}
            {canEditFicha ? <button className="button danger" disabled={busy} onClick={() => remove(current)}>Excluir ficha</button> : null}
            <button className="button" onClick={() => setOpenId(null)}>Fechar</button>
          </div>
        </section>
      ) : null}
      <section className="card">
        <div className="toolbar">
          <h2>Fichas</h2>
          <div className="row-actions">
            {/* Imprime com os filtros da tela: nome, emissão da ficha, aniversário, ano, idade e contribuição. */}
            <Link className="button" href={`/sistema/trabalhadores/lista?${new URLSearchParams(Object.entries({ status, department, q: search.trim() }).filter(([, v]) => v))}`}>
              ⎙ Lista de trabalhadores
            </Link>
            {originOptions.length && !creating ? <button className="button primary" onClick={() => { setEditing(null); setOpenId(null); setCreating(true); }}>Nova ficha</button> : null}
          </div>
        </div>
        <div className="filters">
          <label>Buscar<input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Nome, departamento ou função" /></label>
          <label>Situação
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Todas</option>
              {(Object.keys(workerStatusLabel) as WorkerStatus[]).map((key) => <option key={key} value={key}>{workerStatusLabel[key]}</option>)}
            </select>
          </label>
          <label>Departamento
            <select value={department} onChange={(e) => setDepartment(e.target.value)}>
              <option value="">Todos</option>
              {departments.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
            </select>
          </label>
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Nome</th><th>Nome na escala</th><th>Departamentos</th><th>Funções (Doutrina)</th><th>Contribuição</th><th>Situação</th><th>Ações</th></tr></thead>
            <tbody>
              {visible.map((w, i) => (
                <tr key={w.id} {...more.extra(i)}>
                  <td><strong>{w.full_name}</strong><br /><span className="muted small">{w.phone || "—"}</span></td>
                  <td className="scale-name-cell">
                    {canEditFicha ? (
                      <>
                        {/* A chave muda com a versão: depois de gravar, o campo mostra o que o banco guardou (ex.: automático). */}
                        <input key={`${w.id}-${w.version}`} defaultValue={w.scale_name ?? ""} maxLength={160} aria-label={`Nome na escala de ${w.full_name}`}
                          title="Como aparece na escala. Digite e aperte Enter (ou saia do campo) para gravar. Em branco volta ao automático."
                          disabled={nameStatus[w.id] === "saving"}
                          onBlur={(event) => void saveScaleName(w, event.currentTarget)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") event.currentTarget.blur();
                            if (event.key === "Escape") { event.currentTarget.value = w.scale_name ?? ""; event.currentTarget.blur(); }
                          }} />
                        {nameStatus[w.id] === "saving" ? <span className="muted small">Gravando…</span>
                          : nameStatus[w.id] === "saved" ? <span className="muted small">Gravado ✓</span>
                            : nameStatus[w.id] === "error" ? <span className="small" style={{ color: "var(--danger)" }}>Não gravou</span> : null}
                      </>
                    ) : (w.scale_name || "—")}
                  </td>
                  <td>{w.departments.map(label).join(", ")}<br /><span className="muted small">Solicitante: {w.origin_department ? label(w.origin_department) : "—"}</span></td>
                  <td>{w.functions.join(", ") || "—"}</td>
                  <td>{contributionLabel(w.contribution_cents, w.contribution_due_day)}</td>
                  <td><span className={`status ${workerStatusTone[w.status]}`}>{workerStatusLabel[w.status]}</span></td>
                  <td>
                    <button className="button" style={{ whiteSpace: "nowrap" }} onClick={() => { setEditing(null); setCreating(false); setOpenId(w.id); }}>Abrir ficha</button>
                  </td>
                </tr>
              ))}
              {!visible.length ? <tr><td colSpan={7}>Nenhuma ficha encontrada neste filtro.</td></tr> : null}
            </tbody>
          </table>
        </div>
        {more.button}
      </section>
    </div>
  );
}
