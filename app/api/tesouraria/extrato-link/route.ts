import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { assertSameOrigin } from "@/lib/csrf";
import { errorResponse } from "@/lib/errors";
import { monthSchema, requireTreasury } from "@/lib/treasury";
import { createShare, listShares, revokeShare } from "@/lib/treasury-share";

const noStore = { "Cache-Control": "private, no-store" };

/** Links para classificar o extrato do mês (`?month=AAAA-MM`). */
export async function GET(request: Request) {
  try {
    const actor = await requireActor();
    await requireTreasury(actor, "update", "extrato");
    const month = monthSchema.parse(new URL(request.url).searchParams.get("month"));
    return Response.json({ shares: await listShares(month) }, { headers: noStore });
  } catch (error) {
    return errorResponse(error);
  }
}

/** `{action:"create", month, recipient}` → link e senha (a senha só aparece agora) · `{action:"revoke", id}`. */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    const body = await request.json();
    const { action } = z.object({ action: z.enum(["create", "revoke"], { message: "Ação inválida." }) }).parse(body);
    if (action === "create") return Response.json({ ok: true, ...await createShare(actor, body) }, { headers: noStore });
    await revokeShare(actor, String((body as { id?: unknown }).id ?? ""));
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return errorResponse(error);
  }
}
