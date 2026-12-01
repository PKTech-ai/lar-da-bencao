import { requireActor } from "@/lib/auth";
import { assertSameOrigin } from "@/lib/csrf";
import { errorResponse } from "@/lib/errors";
import { lineCandidates, reconcileLine, requireTreasury } from "@/lib/treasury";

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
    return Response.json({ ok: true, ...await reconcileLine(actor, await request.json()) });
  } catch (error) {
    return errorResponse(error);
  }
}
