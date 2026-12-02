import { cookies } from "next/headers";
import { z } from "zod";
import { assertSameOrigin } from "@/lib/csrf";
import { errorResponse } from "@/lib/errors";
import { requireFlag } from "@/lib/feature-flags";
import { cookieOptions } from "@/lib/ingressos/acesso";
import { TREASURY_FLAG } from "@/lib/treasury";
import { classifyLine, enterShare, SHARE_COOKIE, sessionShare, sharedLines } from "@/lib/treasury-share";

/** Link para classificar o extrato (público; protegido por token + senha). */
type Context = { params: Promise<{ token: string }> };
const noStore = { "Cache-Control": "private, no-store" };

export async function GET(_request: Request, { params }: Context) {
  try {
    await requireFlag(TREASURY_FLAG);
    const { token } = await params;
    const share = await sessionShare(token, (await cookies()).get(SHARE_COOKIE)?.value);
    return Response.json(await sharedLines(share), { headers: noStore });
  } catch (error) {
    return errorResponse(error);
  }
}

/** `{action:"enter", pin}` abre a sessão · `{action:"classify", line_id, kind, account_code, note}` guarda a classificação. */
export async function POST(request: Request, { params }: Context) {
  try {
    assertSameOrigin(request);
    await requireFlag(TREASURY_FLAG);
    const { token } = await params;
    const body = await request.json().catch(() => ({}));
    const { action } = z.object({ action: z.enum(["enter", "classify"], { message: "Ação inválida." }) }).parse(body);
    const store = await cookies();
    if (action === "enter") {
      const session = await enterShare(token, body);
      store.set(SHARE_COOKIE, session.value, cookieOptions(session.maxAge));
      return Response.json({ ok: true }, { headers: noStore });
    }
    const share = await sessionShare(token, store.get(SHARE_COOKIE)?.value);
    return Response.json({ ok: true, ...await classifyLine(share, body) }, { headers: noStore });
  } catch (error) {
    return errorResponse(error);
  }
}
