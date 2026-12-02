import { z } from "zod";
import { assertSameOrigin } from "@/lib/csrf";
import { errorResponse } from "@/lib/errors";
import { requireFlag } from "@/lib/feature-flags";
import { TREASURY_FLAG } from "@/lib/treasury";
import { classifyLine, openShare, sharedLines } from "@/lib/treasury-share";

/** Link para classificar o extrato (público; quem tem o link entra, sem senha). */
type Context = { params: Promise<{ token: string }> };
const noStore = { "Cache-Control": "private, no-store" };

export async function GET(_request: Request, { params }: Context) {
  try {
    await requireFlag(TREASURY_FLAG);
    const { token } = await params;
    return Response.json(await sharedLines(await openShare(token)), { headers: noStore });
  } catch (error) {
    return errorResponse(error);
  }
}

/** `{action:"classify", line_id, kind, account_code, note}` guarda a classificação. */
export async function POST(request: Request, { params }: Context) {
  try {
    assertSameOrigin(request);
    await requireFlag(TREASURY_FLAG);
    const { token } = await params;
    const body = await request.json().catch(() => ({}));
    z.object({ action: z.enum(["classify"], { message: "Ação inválida." }) }).parse(body);
    const share = await openShare(token);
    return Response.json({ ok: true, ...await classifyLine(share, body) }, { headers: noStore });
  } catch (error) {
    return errorResponse(error);
  }
}
