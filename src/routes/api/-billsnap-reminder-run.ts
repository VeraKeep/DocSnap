/**
 * Daily BillSnap reminder run — the cron endpoint.
 *
 * GET /api/billsnap-reminder-run, called once a day by the Vercel cron
 * declared in build-vercel.sh (see the note there about why this repo's
 * Build Output API deploy carries the schedule in `.vercel/output/config.json`
 * rather than vercel.json).
 *
 * Auth: `Authorization: Bearer $CRON_SECRET`. Vercel sends that header
 * automatically for cron invocations when CRON_SECRET is set on the project.
 * Fail closed: if CRON_SECRET is unset the route is 401, not an open door —
 * an unconfigured deployment must never be a public "send every reminder" URL.
 *
 * The run itself is idempotent (see src/features/billsnap/reminders.ts), so a
 * retried or duplicated invocation cannot send a reminder twice.
 */

import { runBillReminders } from "../../features/billsnap/reminders";

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function unauthorized(message: string): Response {
  return json({ ok: false, code: "unauthorized", message }, 401);
}

async function run(request: Request): Promise<Response> {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return unauthorized(
      "CRON_SECRET is not set on this deployment — the reminder run is disabled.",
    );
  }

  const header = request.headers.get("authorization") ?? "";
  if (header !== `Bearer ${expected}`) {
    return unauthorized("Invalid or missing bearer token.");
  }

  try {
    const result = await runBillReminders({ now: new Date() });
    return json({ ok: true, ...result }, 200);
  } catch (error) {
    // The run counts per-bill failures itself; reaching here means the query
    // itself failed. Report it without leaking SQL or credentials.
    const message =
      error instanceof Error && error.message ? error.message : "Reminder run failed.";
    return json({ ok: false, code: "run_failed", message }, 500);
  }
}

export async function GET(request: Request): Promise<Response> {
  return run(request);
}

/** POST is accepted for manual operator runs with the same bearer token. */
export async function POST(request: Request): Promise<Response> {
  return run(request);
}
