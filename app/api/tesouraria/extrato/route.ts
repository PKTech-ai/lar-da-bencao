import { requireActor } from "@/lib/auth";
import { assertSameOrigin } from "@/lib/csrf";
import { errorResponse } from "@/lib/errors";
import { hasModule } from "@/lib/permissions";
import { deleteStatement, importStatement, monthSchema, reconcileCapabilities, requireTreasury, statementLines } from "@/lib/treasury";
import { applyStatementRules, listRules } from "@/lib/treasury-rules";
import { listShares } from "@/lib/treasury-share";

const monthOf = (request: Request) => monthSchema.parse(new URL(request.url).searchParams.get("month") ?? new Date().toISOString().slice(0, 7));

export async function GET(request: Request) {
  try {
    const actor = await requireActor();
    await requireTreasury(actor, "read", "extrato");
    const month = monthOf(request);
    const [lines, canDelete, reconcile, rules] = await Promise.all([
      statementLines(month), hasModule(actor, "tesouraria", "extrato", "delete"), reconcileCapabilities(actor), listRules()
    ]);
    // Links para classificar: só quem concilia vê (e gera).
    const shares = reconcile.reconcile ? await listShares(month) : [];
    return Response.json({ lines, rules, shares, capabilities: { delete: canDelete, ...reconcile } }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    await requireTreasury(actor, "create", "extrato");
    const body = await request.json();
    const imported = await importStatement(actor, body);
    // As linhas que batem com uma regra entram lançadas e conciliadas; se algo falhar, o extrato já está importado.
    let ruled = null;
    try {
      ruled = await applyStatementRules(actor, monthSchema.parse((body as { reference_month?: unknown }).reference_month));
    } catch (error) {
      console.error("regras do extrato", error);
    }
    return Response.json({ ...imported, ruled }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Exclui o extrato importado do mês (`?month=AAAA-MM`) para importar de novo. */
export async function DELETE(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    await requireTreasury(actor, "delete", "extrato");
    return Response.json(await deleteStatement(actor, monthOf(request)));
  } catch (error) {
    return errorResponse(error);
  }
}
