import { requireActor } from "@/lib/auth";
import { assertSameOrigin } from "@/lib/csrf";
import { errorResponse } from "@/lib/errors";
import { hasModule } from "@/lib/permissions";
import { deleteStatement, importStatement, monthSchema, reconcileCapabilities, requireTreasury, statementLines } from "@/lib/treasury";

const monthOf = (request: Request) => monthSchema.parse(new URL(request.url).searchParams.get("month") ?? new Date().toISOString().slice(0, 7));

export async function GET(request: Request) {
  try {
    const actor = await requireActor();
    await requireTreasury(actor, "read", "extrato");
    const [lines, canDelete, reconcile] = await Promise.all([
      statementLines(monthOf(request)), hasModule(actor, "tesouraria", "extrato", "delete"), reconcileCapabilities(actor)
    ]);
    return Response.json({ lines, capabilities: { delete: canDelete, ...reconcile } }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    await requireTreasury(actor, "create", "extrato");
    return Response.json(await importStatement(actor, await request.json()), { status: 201 });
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
