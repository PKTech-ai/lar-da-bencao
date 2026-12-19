/** Controle mensal de frequência da Doutrina (paridade com DOCTRINE_ATTENDANCE_CONFIG do mock). */
import { monthDays } from "@/lib/doutrina-scale";

/** outsideTotal: a linha é lançada e guardada, mas não entra no total do dia nem nos totais do mês. */
export type AttendanceRow = { id: string; label: string; outsideTotal?: true } | { section: string; note?: string };

// Quem passa pela recepção segue para as atividades do dia: somar as duas partes contaria a pessoa duas vezes.
const RECEPTION: AttendanceRow[] = [
  { section: "Recepção / Atendimento", note: "Não entra no total do dia" },
  { id: "rec_primeira", label: "Primeira vez", outsideTotal: true },
  { id: "rec_continuacao", label: "Continuação", outsideTotal: true },
  { id: "rec_reentrevista", label: "Reentrevista", outsideTotal: true },
  { id: "rec_sem_ficha", label: "S/Ficha", outsideTotal: true }
];

/** Formato atual de cada dia. Formato que mudou: o antigo fica em EARLIER_ROWS, para os meses de antes. */
export const ATTENDANCE_CONFIG: Record<number, { label: string; rows: AttendanceRow[] }> = {
  1: { label: "SEGUNDA-FEIRA", rows: [{ id: "med_internal", label: "Mediúnica — funcionamento interno" }] },
  3: {
    label: "QUARTA-FEIRA",
    rows: [
      ...RECEPTION,
      { section: "Estudos e atividades" },
      { id: "ese_g1", label: "Grupo ESE — G-1" },
      { id: "ese_g2", label: "Grupo ESE — G-2" },
      { id: "ese_g3", label: "Grupo ESE — G-3" },
      { id: "esde_g1", label: "ESDE — G-1" },
      { id: "mediunica", label: "Mediúnica" },
      { id: "grupo_passe", label: "Grupo do Passe" }
    ]
  },
  4: { label: "QUINTA-FEIRA", rows: [{ id: "mep", label: "Estudo do MEP" }] },
  5: {
    label: "SEXTA-FEIRA",
    rows: [
      ...RECEPTION,
      { section: "Palestra e atividades" },
      { id: "palestra", label: "Palestra Pública" },
      { id: "mediunica", label: "Mediúnica" },
      { id: "grupo_passe", label: "Grupo do Passe" }
    ]
  },
  6: { label: "SÁBADO", rows: [{ id: "estudo_obra", label: "Estudo de Obra" }, { id: "caravana_lar", label: "Caravana no Lar" }] },
  0: {
    label: "DOMINGO",
    rows: [{ id: "palestra", label: "Palestra Pública" }, { id: "mediunica", label: "Mediúnica" }, { id: "grupo_passe", label: "Grupo do Passe" }]
  }
};

export const ATTENDANCE_DOWS = [1, 3, 4, 5, 6, 0] as const;

/**
 * Formatos antigos: valem para os meses anteriores a `before` (AAAA-MM). Os números lançados nas linhas
 * que saíram continuam guardados, mas nos meses do formato novo não aparecem nem somam.
 */
const EARLIER_ROWS: { dow: number; before: string; rows: AttendanceRow[] }[] = [
  {
    dow: 5, before: "2026-12",
    rows: [
      { section: "Atendimento público" },
      { id: "recepcao", label: "Recepção" },
      { id: "palestra", label: "Palestra Pública" },
      { id: "entrevista", label: "Entrevista" },
      { section: "Atividades complementares" },
      { id: "mediunica", label: "Mediúnica" },
      { id: "grupo_passe", label: "Grupo do Passe" }
    ]
  }
];

/** As linhas do dia da semana no formato que vale para o mês. */
export function attendanceRows(ym: string, dow: number): AttendanceRow[] {
  const earlier = EARLIER_ROWS.filter((item) => item.dow === dow && ym < item.before).sort((a, b) => a.before.localeCompare(b.before))[0];
  return earlier?.rows ?? ATTENDANCE_CONFIG[dow]?.rows ?? [];
}

const dowOf = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
const rowOf = (date: string, rowId: string) =>
  attendanceRows(date.slice(0, 7), dowOf(date)).find((row): row is Extract<AttendanceRow, { id: string }> => "id" in row && row.id === rowId);

/** O número entra no total do dia: a linha existe no formato do mês e não está fora da soma. */
export const countsInTotal = (date: string, rowId: string) => {
  const row = rowOf(date, rowId);
  return Boolean(row && !row.outsideTotal);
};

/** A data pertence ao mês e o dia da semana tem a atividade. */
export function isValidAttendanceCell(ym: string, date: string, rowId: string) {
  if (!date.startsWith(`${ym}-`)) return false;
  const day = Number(date.slice(8, 10));
  return monthDays(ym, dowOf(date)).includes(day) && Boolean(rowOf(date, rowId));
}

export type AttendanceValue = { date: string; row_id: string; value: number };

export function attendanceStats(values: readonly AttendanceValue[]) {
  const perDay = new Map<string, number>();
  for (const item of values) if (countsInTotal(item.date, item.row_id)) perDay.set(item.date, (perDay.get(item.date) ?? 0) + item.value);
  const launched = [...perDay].filter(([, total]) => total > 0).sort(([a], [b]) => a.localeCompare(b));
  const total = launched.reduce((sum, [, value]) => sum + value, 0);
  const max = launched.reduce<[string, number] | null>((best, entry) => (!best || entry[1] > best[1] ? entry : best), null);
  return {
    perDay: Object.fromEntries(perDay),
    encounters: launched.length,
    total,
    average: launched.length ? Math.round(total / launched.length) : 0,
    max: max ? { date: max[0], total: max[1] } : null
  };
}
