/**
 * BillSnap reminder sending — the daily job.
 *
 * `bills.reminder_lead_days` has been written by the setter since BillSnap
 * shipped and read by nothing. This module is the reader: it finds bills whose
 * due date is `reminder_lead_days` away from today and emails the owner.
 *
 * SEND-ONCE, AND WHY THIS ORDER
 * -----------------------------
 * The job never asks "has this been sent?" and then sends — that is a check
 * two concurrent runs can both pass. Instead it *claims* the reminder in the
 * database first:
 *
 *   1. INSERT INTO bill_reminder_sends (bill_id, due_date, status)
 *      VALUES (…, 'pending')
 *      ON CONFLICT (bill_id, due_date) DO NOTHING
 *      RETURNING id;
 *   2. No row returned → another run already owns this reminder → skip.
 *   3. Row returned → this run owns it. Send.
 *   4. Success → mark the row 'sent' with the provider message id and sent_at.
 *   5. Failure → DELETE the pending row, so the next run retries, and count it
 *      as failed. A failed send is never left looking sent.
 *
 * The UNIQUE (bill_id, due_date) constraint on bill_reminder_sends is what
 * makes the duplicate impossible: the insert either wins or does nothing, and
 * Postgres decides that atomically. A second run of the same day, a cron
 * retried by the platform, or two overlapping invocations all lose the insert
 * and send nothing. Because the claim happens *before* the send and the row is
 * only removed on failure, a crash between claim and send leaves a 'pending'
 * row that blocks a duplicate — an at-most-once reminder, never a double one.
 *
 * No new dependency: the provider is called with `fetch`, and the sender is
 * injected so tests can run against a fake with no network at all.
 */

import { sql as defaultQuery } from "../../db";

/** The subset of the shared SQL tag this module uses (same shape as src/db.ts). */
export type ReminderQuery = (
  parts: TemplateStringsArray,
  ...values: unknown[]
) => Promise<Record<string, unknown>[]>;

export interface ReminderEmail {
  to: string;
  subject: string;
  text: string;
}

/** Injected transport. Resolves with the provider's message id, or throws. */
export interface ReminderSender {
  send(email: ReminderEmail): Promise<{ id: string }>;
}

export interface ReminderRunResult {
  /** Bills selected as due today by their own reminder_lead_days. */
  candidates: number;
  /** Reminders actually sent in this run. */
  sent: number;
  /** Candidates another run had already claimed (the send-once rule). */
  skippedAlreadySent: number;
  /** Candidates whose owner has no email address on file. */
  skippedNoEmail: number;
  /** Candidates whose send failed — no 'sent' row is left behind. */
  failed: number;
  /** Set when the whole run could not send (e.g. no API key). */
  reason?: string;
}

export const DEFAULT_REMINDER_FROM = "BillSnap <reminders@docsnapapp.com>";

/** UTC calendar day, 'YYYY-MM-DD'. The whole job works in UTC. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function money(value: unknown): string {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return "an amount we could not read";
  return `$${n.toFixed(2)}`;
}

/**
 * The email itself. Plain, honest, and naming the vendor, the amount and the
 * due date — nothing it cannot source, and no claim the job does not keep.
 */
export function buildReminderEmail(input: {
  vendor: string | null;
  amount: unknown;
  dueDate: string;
  leadDays: number;
}): { subject: string; text: string } {
  const vendor = input.vendor?.trim() || "A bill";
  const subject = `BillSnap reminder: ${vendor} is due ${input.dueDate}`;
  const lead =
    input.leadDays === 0
      ? "It is due today."
      : `It is due in ${input.leadDays} day${input.leadDays === 1 ? "" : "s"}.`;
  const text = [
    `This is the BillSnap reminder you set up.`,
    ``,
    `Vendor: ${vendor}`,
    `Amount: ${money(input.amount)}`,
    `Due: ${input.dueDate}`,
    ``,
    lead,
    `Open DocSnap to view the bill or mark it paid. Reminders stop once the bill is marked paid or archived.`,
    ``,
    `— BillSnap, from DocSnap`,
  ].join("\n");
  return { subject, text };
}

/**
 * Resend HTTP API over `fetch` — no SDK, no new dependency.
 *
 * The API key is never logged and never put in an error message, and the
 * recipient address is never logged in full: a failure reports the HTTP status
 * and the provider's error code only.
 */
export function createResendSender(
  apiKey: string,
  from: string = DEFAULT_REMINDER_FROM,
  fetchImpl: typeof fetch = fetch,
): ReminderSender {
  return {
    async send(email) {
      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from,
          to: [email.to],
          subject: email.subject,
          text: email.text,
        }),
      });

      if (!response.ok) {
        // Provider error text can echo the recipient; keep it to the status
        // and the provider's error code so nothing identifying reaches a log.
        let code = "";
        try {
          const body = (await response.json()) as { name?: unknown; error?: { code?: unknown } };
          const raw = body?.error?.code ?? body?.name;
          if (typeof raw === "string") code = ` (${raw.slice(0, 40)})`;
        } catch {
          /* non-JSON error body — status alone is enough */
        }
        throw new Error(`Resend rejected the reminder: HTTP ${response.status}${code}`);
      }

      const body = (await response.json()) as { id?: unknown };
      if (typeof body?.id !== "string" || !body.id) {
        throw new Error("Resend accepted the request but returned no message id");
      }
      return { id: body.id };
    },
  };
}

export interface RunBillRemindersOptions {
  /** Fixed clock for the run. Defaults to now. */
  now?: Date;
  /** SQL tag. Defaults to the shared connection in src/db.ts. */
  query?: ReminderQuery;
  /** Injected transport. Defaults to Resend using `apiKey`. */
  sender?: ReminderSender;
  /** Resend key. Defaults to process.env.RESEND_API_KEY; absent = fail closed. */
  apiKey?: string;
  /** From address. Defaults to BILLSNAP_REMINDER_FROM. */
  from?: string;
}

interface Candidate {
  id: number;
  vendor: string | null;
  amount_due: unknown;
  due_date: string;
  leadDays: number;
  email: string | null;
}

/**
 * Run the reminders for one UTC day. Returns counts; never throws for a single
 * bill's failure, so one bad send cannot stop the rest of the run.
 */
export async function runBillReminders(
  options: RunBillRemindersOptions = {},
): Promise<ReminderRunResult> {
  const now = options.now ?? new Date();
  const query = options.query ?? defaultQuery;
  const today = utcDay(now);

  const result: ReminderRunResult = {
    candidates: 0,
    sent: 0,
    skippedAlreadySent: 0,
    skippedNoEmail: 0,
    failed: 0,
  };

  // Selection is entirely in SQL, including the date arithmetic: a bill is due
  // when its due_date equals today + its own reminder_lead_days. Paid and
  // archived bills are done — no reminder. LEFT JOIN so a user with no email is
  // counted (skippedNoEmail) rather than silently dropped from the run.
  const rows = await query`
    SELECT b.id, b.vendor, b.amount_due, b.due_date, b.reminder_lead_days, u.email
      FROM bills b
      LEFT JOIN users u ON u.clerk_user_id = b.clerk_user_id
     WHERE b.reminder_lead_days IS NOT NULL
       AND b.due_date IS NOT NULL
       AND b.status <> 'Paid'
       AND b.status <> 'Archived'
       AND b.due_date = to_char(${today}::date + b.reminder_lead_days, 'YYYY-MM-DD')
     ORDER BY b.id
  `;

  const candidates: Candidate[] = rows.map((row) => ({
    id: Number(row.id),
    vendor: (row.vendor as string | null) ?? null,
    amount_due: row.amount_due,
    due_date: String(row.due_date),
    leadDays: Number(row.reminder_lead_days ?? 0),
    email: typeof row.email === "string" && row.email.trim() ? row.email.trim() : null,
  }));

  result.candidates = candidates.length;
  if (candidates.length === 0) return result;

  const apiKey = options.apiKey ?? process.env.RESEND_API_KEY;
  const sendable = candidates.filter((bill) => {
    if (bill.email) return true;
    result.skippedNoEmail++;
    return false;
  });

  // Fail closed: with no key nothing is claimed and nothing is sent, so the
  // pending rows stay free for the day the key is configured. One clear
  // reason, no per-bill retry storm.
  if (!apiKey) {
    result.failed = sendable.length;
    result.reason = "RESEND_API_KEY is not set — no reminder was sent.";
    return result;
  }

  const sender =
    options.sender ??
    createResendSender(apiKey, options.from ?? process.env.BILLSNAP_REMINDER_FROM ?? DEFAULT_REMINDER_FROM);

  for (const bill of sendable) {
    // 1. Claim. Whoever gets a row back owns the send; everyone else skips.
    const claimed = await query`
      INSERT INTO bill_reminder_sends (bill_id, due_date, status)
      VALUES (${bill.id}, ${bill.due_date}, 'pending')
      ON CONFLICT (bill_id, due_date) DO NOTHING
      RETURNING id
    `;
    const sendId = claimed[0]?.id;
    if (sendId == null) {
      result.skippedAlreadySent++;
      continue;
    }

    const { subject, text } = buildReminderEmail({
      vendor: bill.vendor,
      amount: bill.amount_due,
      dueDate: bill.due_date,
      leadDays: bill.leadDays,
    });

    try {
      const message = await sender.send({ to: bill.email as string, subject, text });
      // 3. Only the provider's acceptance makes a reminder 'sent'.
      await query`
        UPDATE bill_reminder_sends
           SET status = 'sent', provider_message_id = ${message.id}, sent_at = NOW()
         WHERE id = ${sendId}
           AND status = 'pending'
      `;
      result.sent++;
    } catch {
      // 4. Failure releases the claim so the next run retries. The row is never
      // left behind as 'sent' — a failed send must never look delivered.
      await query`
        DELETE FROM bill_reminder_sends
         WHERE id = ${sendId}
           AND status = 'pending'
      `;
      result.failed++;
    }
  }

  return result;
}
