import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { assertSameOrigin } from "@/lib/csrf";
import { errorResponse } from "@/lib/errors";
import { monthSchema, requireTreasury } from "@/lib/treasury";
import { applyStatementRules, deleteRule, listRules, saveRule } from "@/lib/treasury-rules";

/** Regras do extrato ("histórico que começa com … vai para a conta …"). */
export async function GET() {
  try {
    const actor = await requireActor();
    await requireTreasury(actor, "read", "extrato");
    return Response.json({ rules: await listRules() }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

const actionSchema = z.object({ action: z.enum(["save", "delete", "apply"], { message: "Ação inválida." }) });

/** `{action:"save", id?, pattern, direction?, account_code, cost_center, payment_method}` · `{action:"delete", id}` · `{action:"apply", month}`. */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    const body = await request.json();
    const { action } = actionSchema.parse(body);
    if (action === "save") return Response.json({ ok: true, ...await saveRule(actor, body) });
    if (action === "delete") {
      await deleteRule(actor, String((body as { id?: unknown }).id ?? ""));
      return Response.json({ ok: true });
    }
    await requireTreasury(actor, "update", "extrato");
    return Response.json({ ok: true, ...await applyStatementRules(actor, monthSchema.parse((body as { month?: unknown }).month)) });
  } catch (error) {
    return errorResponse(error);
  }
}
