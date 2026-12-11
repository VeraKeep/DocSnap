/**
 * QA-only preview diagnostic — proves which database this deployment is
 * connected to, without exposing any identifier.
 *
 * GET /api/qa-marker
 *
 * Fails closed: the request is refused unless QA_DIAGNOSTIC_TOKEN is set and
 * the caller presents `Authorization: Bearer <that token>`.
 *
 * The response body is always exactly {"ok":true} or {"ok":false} — never a
 * host, a count, an error message or the marker itself, and nothing is logged.
 *
 * Handled directly by serve.ts (the "-" prefix keeps this out of TanStack
 * Start's file router).
 */
import { sql } from "../../db";

const BEARER = "Bearer ";

/** Constant-time-ish string comparison so a token check leaks no length timing. */
function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function tokenAccepted(req: Request): boolean {
  const expected = process.env.QA_DIAGNOSTIC_TOKEN;
  if (!expected) return false;
  const header = req.headers.get("authorization");
  if (!header || !header.startsWith(BEARER)) return false;
  const given = header.slice(BEARER.length).trim();
  if (!given) return false;
  return sameString(given, expected);
}

function answer(ok: boolean, status = 200): Response {
  return new Response(JSON.stringify({ ok }), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

export async function GET(req: Request): Promise<Response> {
  if (!tokenAccepted(req)) return answer(false, 401);

  const expectedMarker = process.env.QA_PREVIEW_MARKER;
  if (!expectedMarker) return answer(false);

  let rows: Record<string, unknown>[];
  try {
    rows = await sql`SELECT marker FROM qa_preview_marker WHERE id = 1`;
  } catch {
    // Any database error is a plain "not this database" — no details escape.
    return answer(false);
  }

  const row = Array.isArray(rows) ? rows[0] : undefined;
  const marker = row && typeof row.marker === "string" ? row.marker : null;
  return answer(marker !== null && sameString(marker, expectedMarker));
}
