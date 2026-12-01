import { requireActor } from "@/lib/auth";
import { assertSameOrigin } from "@/lib/csrf";
import { errorResponse } from "@/lib/errors";
import { lineCandidates, reconcileLine, requireTreasury } from "@/lib/treasury";
import { reconcileBatch } from "@/lib/treasury-rules";

/** O que dá para vincular a uma linha do extrato (`?line=<id>&month=AAAA-MM` — o mês da contribuição). */
export async function GET(request: Request) {
  try {
    const actor = await requireActor();
    await requireTreasury(actor, "update", "extrato");
    return Response.json(await lineCandidates(actor, new URL(request.url).searchParams), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    await requireTreasury(actor, "update", "extrato");
    const body = await request.json();
    // Lote: várias linhas viram, cada uma, um lançamento já conciliado (e, se pedido, guarda a regra).
    if ((body as { action?: unknown } | null)?.action === "batch") return Response.json({ ok: true, ...await reconcileBatch(actor, body) });
    return Response.json({ ok: true, ...await reconcileLine(actor, body) });
  } catch (error) {
    return errorResponse(error);
  }
}
