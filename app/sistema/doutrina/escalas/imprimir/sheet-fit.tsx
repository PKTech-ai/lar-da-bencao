"use client";

import { useEffect } from "react";

// Na hora de imprimir, cada dia ganha a maior letra com que cabe numa folha: o dia com folga cresce até encher a folha
// (no máximo MAX_SCALE, para os dias não ficarem muito diferentes entre si) e o que passaria um pouco de uma folha é
// reduzido (até MIN_SCALE) para caber inteiro. Se nem assim couber, fica no tamanho normal e continua na folha seguinte,
// com o cabeçalho repetido. Os fatores valem sobre a letra base da folha (page.tsx, 20% maior que a original):
// 1,333 dá 60% maior que a original e 0,92 ainda fica 10% maior. O botão do PDF (share-pdf-button) usa a mesma regra.
export const PAGE_HEIGHT_PX = (194 * 96) / 25.4; // A4 deitada (210 mm) menos as margens de 8 mm em cima e embaixo
export const SAFETY = 0.97;
const MIN_SCALE = 0.92;
const MAX_SCALE = 1.333;

/** Deixa em --sp-scale a maior letra com que o dia cabe numa folha e a devolve; null (e letra normal) se nem reduzindo couber.
 *  Mede na largura da folha: o dia precisa estar dentro de .sp-measuring ou .sp-pdf (281 mm). */
export function fitDayScale(day: HTMLElement): number | null {
  const frame = day.querySelector<HTMLElement>(".sp-frame");
  if (!frame) return null;
  const avail = PAGE_HEIGHT_PX * SAFETY;
  const fits = (scale: number) => { day.style.setProperty("--sp-scale", String(scale)); return frame.offsetHeight <= avail; };
  let lo: number;
  let hi: number;
  if (fits(1)) {
    if (fits(MAX_SCALE)) return MAX_SCALE;
    lo = 1;
    hi = MAX_SCALE;
  } else {
    if (!fits(MIN_SCALE)) { day.style.removeProperty("--sp-scale"); return null; }
    lo = MIN_SCALE;
    hi = 1;
  }
  for (let i = 0; i < 7; i++) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }
  day.style.setProperty("--sp-scale", lo.toFixed(3));
  return lo;
}

export function SheetFit() {
  useEffect(() => {
    const root = document.querySelector<HTMLElement>(".scale-print");
    if (!root) return;
    const days = () => [...root.querySelectorAll<HTMLElement>(".sp-day")];
    const fit = () => {
      root.classList.add("sp-measuring"); // mede na largura da folha (281 mm), não na largura da tela
      for (const day of days()) fitDayScale(day);
      root.classList.remove("sp-measuring");
    };
    const reset = () => days().forEach((day) => day.style.removeProperty("--sp-scale"));
    window.addEventListener("beforeprint", fit);
    window.addEventListener("afterprint", reset);
    return () => {
      window.removeEventListener("beforeprint", fit);
      window.removeEventListener("afterprint", reset);
    };
  }, []);
  return null;
}
