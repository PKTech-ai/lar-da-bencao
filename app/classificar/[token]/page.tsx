import type { Metadata } from "next";
import { Brand } from "@/components/brand";
import { isFlagEnabled } from "@/lib/feature-flags";
import { TREASURY_FLAG } from "@/lib/treasury";
import { sharePreview } from "@/lib/treasury-share";
import { ClassificarExtrato } from "./classificar-extrato";
import "./classificar.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Classificar o extrato — Lar da Bênção", robots: { index: false, follow: false } };

const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

/** Página do link que a Tesouraria manda para classificar o extrato do mês (senha de 6 números; sem login). */
export default async function ClassificarPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const share = (await isFlagEnabled(TREASURY_FLAG)) ? await sharePreview(token) : null;
  const [year, month] = (share?.month ?? "").split("-").map(Number);

  return (
    <main className="auth-shell classify-public">
      <section className="auth-card" aria-labelledby="classify-title">
        <Brand />
        {share ? (
          <>
            <h1 id="classify-title">Classificar o extrato de {MONTHS[month - 1]} de {year}</h1>
            <ClassificarExtrato token={token} recipient={share.recipient} />
          </>
        ) : (
          <>
            <h1 id="classify-title">Link não encontrado</h1>
            <div className="notice" role="status">O link venceu, foi cancelado ou não foi copiado inteiro. Peça um link novo à Tesouraria do Lar da Bênção.</div>
          </>
        )}
      </section>
    </main>
  );
}
