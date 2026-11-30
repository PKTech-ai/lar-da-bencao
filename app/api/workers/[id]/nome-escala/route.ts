import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { appendAudit } from "@/lib/audit";
import { assertSameOrigin } from "@/lib/csrf";
import { transaction } from "@/lib/db";
import { AppError, AuthorizationError, errorResponse } from "@/lib/errors";
import { requireFlag } from "@/lib/feature-flags";
import { canEditWorkerFicha } from "@/lib/workers";

/**
 * Troca só o nome na escala, direto na lista de fichas (sem abrir a ficha). Mesmo dono da correção da ficha:
 * o Administrador do Sistema. Em branco volta ao automático; o banco decide o valor final (app.workers_fill_scale_name).
 */
const schema = z.object({
  scale_name: z.string().trim().max(160).transform((value) => value.replace(/\s+/g, " ")),
  version: z.number().int().positive()
});

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  let actor = null;
  try {
    assertSameOrigin(request);
    actor = await requireActor();
    await requireFlag("module_workers");
    if (!canEditWorkerFicha(actor)) throw new AuthorizationError();
    const id = z.string().uuid().parse((await context.params).id);
    const input = schema.parse(await request.json());
    const author = actor;
    const saved = await transaction(async (client) => {
      const current = await client.query<{ full_name: string; scale_name: string | null; version: number }>(
        "select full_name, scale_name, version from app.workers where id=$1 for update",
        [id]
      );
      const before = current.rows[0];
      if (!before) throw new AppError("Trabalhador não encontrado.", 404, "NOT_FOUND");
      if (before.version !== input.version) throw new AppError("A ficha foi alterada por outra sessão. Recarregue a página.", 409, "VERSION_CONFLICT");
      const updated = await client.query<{ scale_name: string; version: number }>(
        "update app.workers set scale_name=$2, updated_by=$3, updated_at=now(), version=version+1 where id=$1 returning scale_name, version",
        [id, input.scale_name, author.id]
      );
      const after = updated.rows[0];
      await appendAudit(author, {
        category: "Edição", action: "Nome na escala alterado", module: "Trabalhadores", section: "Fichas",
        entityType: "worker", entityId: id, details: `${before.full_name}: ${before.scale_name ?? "—"} → ${after.scale_name}`,
        before: { scale_name: before.scale_name }, after: { scale_name: after.scale_name }
      }, client);
      return after;
    });
    return Response.json({ result: "updated", scale_name: saved.scale_name, version: saved.version });
  } catch (error) {
    if (actor) {
      await appendAudit(actor, {
        category: "Edição", action: "Falha ao alterar nome na escala", module: "Trabalhadores", result: "failed",
        reasonCode: error instanceof AppError ? error.code : "INTERNAL_ERROR"
      }).catch(console.error);
    }
    return errorResponse(error);
  }
}
