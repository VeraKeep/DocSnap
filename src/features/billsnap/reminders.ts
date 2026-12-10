/**
 * BillSnap reminder sending — the daily job.
 *
 * `bills.reminder_lead_days` has been written by the setter since BillSnap
 * shipped and read by nothing. This module is the reader: it emails a bill's
 * owner when their own lead time reaches zero, and retries a reminder that
 * could not be sent while the bill is still due and unpaid.
 *
 * CONSENT COMES FROM ONE PLACE
 * ----------------------------
 * `users.reminders_email_opt_in_at` is the only consent signal. A saved
 * reminder lead, an edited bill, or an email address on file is not consent:
 * a user whose opt-in is NULL is not even a candidate.
 *
 * SEND-ONCE, AND WHY THIS ORDER
 * -----------------------------
 * The job never asks "has this been sent?" and then sends — that is a check
 * two concurrent runs can both pass. Instead it *claims* the reminder in the
 * database first:
 *
 *   1. INSERT INTO bill_reminder_sends (…, status 'pending', idempotency_key)
 *      ON CONFLICT (bill_id, due_date) DO NOTHING
 *      RETURNING id, idempotency_key;
 *   2. No row returned → another run owns this reminder → skip.
 *   3. Row returned → this run owns it. Send.
 *   4. Success → mark the row 'sent' with the provider message id and sent_at.
 *   5. Failure → mark the row 'failed' with the attempt count and a provider
 *      status/code, and keep it. Deleting it would throw away the idempotency
 *      key the retry depends on and leave no trace that a reminder was missed.
 *
 * The UNIQUE (bill_id, due_date) constraint on bill_reminder_sends is what
 * makes the duplicate impossible: the insert either wins or does nothing, and
 * Postgres decides that atomically. A second run of the same day, a cron
 * retried by the platform, or two overlapping invocations all lose the insert
 * and send nothing.
 *
 * RETRY — TWO OUTCOMES, NOT ONE
 * -----------------------------
 * The lead day used to be the only chance: a failed send was silently lost.
 * Now a bill stays a candidate while it is still due and unpaid, and a row that
 * is not 'sent' is picked up again on the next run. But a retry is only safe
 * when we know what happened, and there are two different things that can go
 * wrong:
 *
 *   DEFINITE FAILURE — the provider answered and refused (non-2xx). Nothing was
 *   sent, so a retry cannot duplicate anything. The row is 'failed', and it is
 *   retried on the next run, with no time limit, while the bill is due and
 *   unpaid.
 *
 *   POSSIBLY ACCEPTED — we do not know whether the email went out: the request
 *   timed out or the connection dropped, or the provider accepted it and
 *   writing 'sent' failed. The row stays 'pending'. A retry here is only safe
 *   inside the provider's dedupe window, because **Resend deduplicates an
 *   Idempotency-Key for 24 hours only** — a retry after that can deliver a
 *   second email. So a 'pending' row is retried only while its first attempt is
 *   less than 24 hours old; at 24 hours and beyond it is flagged for operator
 *   review and NOT resent. An expired dedupe window is never permission to send
 *   again.
 *
 * `first_attempt_at` is what tells the two sides of that line apart. It is
 * written at claim time and never moves; `last_attempt_at` moves on every
 * attempt and is only used as the in-flight lease (a fresh 'pending' row is
 * another run's work, not ours).
 *
 * The failure this has to survive: the provider accepts the email, then writing
 * the result to the database fails. The row is still 'pending', so the next run
 * retries — and must not send a second email. The key
 * `billsnap:<bill_id>:<due_date>` is written once at claim time and reused on
 * every retry, and it travels to the provider as the Idempotency-Key header, so
 * a retry the provider recognises is recorded as the success it is instead of
 * becoming a duplicate email.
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
  send(
    email: ReminderEmail,
    options: { idempotencyKey: string },
  ): Promise<{ id: string }>;
}

/**
 * Why a possibly-accepted reminder was not retried. Fixed text, so it is safe to
 * put in a log or a cron response: it names no recipient and no message body.
 */
export const POSSIBLY_ACCEPTED_WINDOW_EXPIRED =
  "provider may have accepted; dedupe window expired";

export interface ReminderNeedsReview {
  billId: number;
  reason: string;
}

export interface ReminderRunResult {
  /** Bills selected as due today by their own reminder_lead_days, or as retries. */
  candidates: number;
  /** Reminders actually sent (or confirmed already accepted) in this run. */
  sent: number;
  /** Candidates another run had already claimed (the send-once rule). */
  skippedAlreadySent: number;
  /** Candidates whose owner has no email address on file. */
  skippedNoEmail: number;
  /** Candidates whose send failed or could not be recorded. */
  failed: number;
  /** Bill ids that could not be sent — for the cron response, never addresses. */
  flagged: number[];
  /**
   * Possibly-accepted sends whose provider dedupe window has expired. They were
   * NOT resent: the operator has to look at each one. Bill ids and a fixed
   * reason only — never an address.
   */
  needsReview: ReminderNeedsReview[];
  /** Set when the whole run could not send (e.g. no API key). */
  reason?: string;
}

export const DEFAULT_REMINDER_FROM = "BillSnap <reminders@docsnapapp.com>";

/**
 * How long a 'pending' row is treated as in flight by another run before this
 * run may retry it. The job runs once a day, so this only ever matters for a
 * run that died mid-send: a fresh row is another invocation's, a stale one is
 * nobody's.
 */
const RETRY_LEASE_MS = 15 * 60 * 1000;

/**
 * How long the provider honours an Idempotency-Key. Resend deduplicates a key
 * for 24 hours and no longer, so this is the only span in which retrying a
 * possibly-accepted send is safe. Past it we flag and never resend.
 */
export const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * A definite failure is one the provider answered and refused: `describeFailure`
 * reads the HTTP status out of it. Anything else — a timeout, a dropped
 * connection, an accepted request with no message id — leaves the send
 * possibly-accepted, which is a different retry rule.
 */
export function isDefiniteFailure(error: unknown): boolean {
  return /^HTTP \d{3}/.test(describeFailure(error));
}

/** UTC calendar day, 'YYYY-MM-DD'. The whole job works in UTC. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * The provider idempotency key for one bill on one due date. Deterministic and
 * stored at claim time: every retry of the same (bill_id, due_date) reuses it,
 * and it is never re-minted.
 */
export function reminderIdempotencyKey(billId: number, dueDate: string): string {
  return `billsnap:${billId}:${dueDate}`;
}

/**
 * What to store in `last_error`. The provider status and error code only: a
 * raw error message can echo the recipient address or the message body, so
 * anything we cannot read as an HTTP status becomes a generic phrase.
 */
export function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const status = /HTTP (\d{3})/.exec(message)?.[1];
  const code = /\(([A-Za-z0-9_.-]{1,40})\)/.exec(message)?.[1];
  if (status) return code ? `HTTP ${status} (${code})` : `HTTP ${status}`;
  return "send failed";
}

/**
 * A timestamptz column as milliseconds, or null. PGlite hands back a Date;
 * Postgres drivers differ, so anything unreadable becomes null rather than NaN.
 */
function toMs(value: unknown): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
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
 *
 * `Idempotency-Key` is the stored per-(bill, due date) key: Resend treats a
 * repeat with the same key as the same request, so a retry after a half-written
 * run cannot produce a second email.
 */
export function createResendSender(
  apiKey: string,
  from: string = DEFAULT_REMINDER_FROM,
  fetchImpl: typeof fetch = fetch,
): ReminderSender {
  return {
    async send(email, options) {
      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": options.idempotencyKey,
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
  /** The claim row for this (bill, due date), if one already exists. */
  sendId: number | null;
  /** That row's status, or null when there is no row yet. */
  sendStatus: string | null;
  /** When that row's first attempt was made, in ms, or null if unrecorded. */
  firstAttemptAtMs: number | null;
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
  const nowIso = now.toISOString();
  const leaseIso = new Date(now.getTime() - RETRY_LEASE_MS).toISOString();
  // The oldest first attempt still covered by the provider's dedupe. A
  // 'pending' row older than this must not be resent.
  const windowStartIso = new Date(now.getTime() - DEDUPE_WINDOW_MS).toISOString();

  const result: ReminderRunResult = {
    candidates: 0,
    sent: 0,
    skippedAlreadySent: 0,
    skippedNoEmail: 0,
    failed: 0,
    flagged: [],
    needsReview: [],
  };

  // Selection is entirely in SQL. A bill is a candidate when it is still owed
  // (not Paid, not Archived, not already past its due date), its owner has
  // opted in to reminder email, and either today is its own lead day or a
  // claim row already exists that is not 'sent' — a genuine retry of something
  // that did not land, not a new trigger. A bill created after its lead day has
  // no row, so it is not emailed immediately. LEFT JOIN users so an opted-in
  // user with no email is counted (skippedNoEmail) rather than silently
  // dropped; a user with no opt-in is excluded here and sent nothing.
  const rows = await query`
    SELECT b.id, b.vendor, b.amount_due, b.due_date, b.reminder_lead_days,
           u.email, s.id AS send_id, s.status AS send_status,
           s.first_attempt_at
      FROM bills b
      LEFT JOIN users u ON u.clerk_user_id = b.clerk_user_id
      LEFT JOIN bill_reminder_sends s
             ON s.bill_id = b.id AND s.due_date = b.due_date
     WHERE b.reminder_lead_days IS NOT NULL
       AND b.due_date IS NOT NULL
       AND b.status <> 'Paid'
       AND b.status <> 'Archived'
       AND u.reminders_email_opt_in_at IS NOT NULL
       AND u.reminders_email_opt_out_at IS NULL
       AND b.due_date >= ${today}
       AND (
             b.due_date = to_char(${today}::date + b.reminder_lead_days, 'YYYY-MM-DD')
             OR (s.id IS NOT NULL AND s.status <> 'sent')
           )
     ORDER BY b.id
  `;

  const candidates: Candidate[] = rows.map((row) => ({
    id: Number(row.id),
    vendor: (row.vendor as string | null) ?? null,
    amount_due: row.amount_due,
    due_date: String(row.due_date),
    leadDays: Number(row.reminder_lead_days ?? 0),
    email: typeof row.email === "string" && row.email.trim() ? row.email.trim() : null,
    sendId: row.send_id == null ? null : Number(row.send_id),
    sendStatus: typeof row.send_status === "string" ? row.send_status : null,
    firstAttemptAtMs: toMs(row.first_attempt_at),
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
    result.flagged = sendable.map((bill) => bill.id);
    result.reason = "RESEND_API_KEY is not set — no reminder was sent.";
    return result;
  }

  const sender =
    options.sender ??
    createResendSender(apiKey, options.from ?? process.env.BILLSNAP_REMINDER_FROM ?? DEFAULT_REMINDER_FROM);

  for (const bill of sendable) {
    // 1. Claim. A retry re-uses the row and its stored key; a first attempt
    // inserts one. Whoever gets a row back owns the send; everyone else skips.
    let sendId: number | null = null;
    let idempotencyKey = "";

    if (bill.sendId != null) {
      // A 'pending' row is a send we cannot account for — possibly accepted. It
      // may be retried only inside the provider's 24-hour dedupe window; at 24
      // hours and beyond a retry could deliver a second email, so it is flagged
      // for the operator and never resent. An unrecorded first attempt counts
      // as expired: without it we cannot prove the retry is safe.
      //
      // A 'failed' row is a definite failure — the provider answered and
      // refused — so nothing was sent and the retry has no time limit.
      if (bill.sendStatus === "pending") {
        const firstAttempt = bill.firstAttemptAtMs;
        const insideWindow =
          firstAttempt != null && now.getTime() - firstAttempt < DEDUPE_WINDOW_MS;
        if (!insideWindow) {
          result.needsReview.push({
            billId: bill.id,
            reason: POSSIBLY_ACCEPTED_WINDOW_EXPIRED,
          });
          continue;
        }
      }

      // Take the row only if it definitely failed, or if it is possibly-accepted
      // and still inside the dedupe window and not in flight in another run.
      // The atomic UPDATE means two overlapping runs cannot both win, and the
      // window predicate is repeated here so a concurrent run cannot slip past
      // it either.
      const retried = await query`
        UPDATE bill_reminder_sends
           SET status = 'pending',
               last_attempt_at = ${nowIso}::timestamptz,
               first_attempt_at = COALESCE(first_attempt_at, ${nowIso}::timestamptz)
         WHERE id = ${bill.sendId}
           AND (
                 status = 'failed'
                 OR (
                      status = 'pending'
                      AND first_attempt_at IS NOT NULL
                      AND first_attempt_at > ${windowStartIso}::timestamptz
                      AND (last_attempt_at IS NULL OR last_attempt_at < ${leaseIso}::timestamptz)
                    )
               )
        RETURNING id, idempotency_key
      `;
      if (retried[0]?.id != null) {
        sendId = Number(retried[0].id);
        idempotencyKey = String(retried[0].idempotency_key);
      }
    }

    if (sendId == null) {
      const claimed = await query`
        INSERT INTO bill_reminder_sends
               (bill_id, due_date, status, idempotency_key,
                last_attempt_at, first_attempt_at)
        VALUES (
          ${bill.id},
          ${bill.due_date},
          'pending',
          ${reminderIdempotencyKey(bill.id, bill.due_date)},
          ${nowIso}::timestamptz,
          ${nowIso}::timestamptz
        )
        ON CONFLICT (bill_id, due_date) DO NOTHING
        RETURNING id, idempotency_key
      `;
      if (claimed[0]?.id == null) {
        result.skippedAlreadySent++;
        continue;
      }
      sendId = Number(claimed[0].id);
      idempotencyKey = String(claimed[0].idempotency_key);
    }

    // The key is deterministic, so the computed value is the stored one. This
    // is only a guard: a row must always carry the key it was claimed with.
    if (!idempotencyKey) idempotencyKey = reminderIdempotencyKey(bill.id, bill.due_date);

    const { subject, text } = buildReminderEmail({
      vendor: bill.vendor,
      amount: bill.amount_due,
      dueDate: bill.due_date,
      leadDays: bill.leadDays,
    });

    let messageId: string;
    try {
      // 2. The stored key goes to the provider unchanged on every attempt.
      const message = await sender.send(
        { to: bill.email as string, subject, text },
        { idempotencyKey },
      );
      messageId = message.id;
    } catch (error) {
      // 4. The provider refused it, or the request never completed. Keep the
      // row: it holds the idempotency key the next run needs, and it is the
      // trace that says this reminder could not be sent. Only the status/code
      // is stored.
      //
      // The two are not the same thing. A refusal (non-2xx) is a definite
      // failure: nothing was sent, so the row becomes 'failed' and is retried
      // with no time limit. A timeout or a dropped connection leaves the send
      // possibly-accepted, so the row stays 'pending' and the 24-hour dedupe
      // window decides whether it may be retried.
      result.failed++;
      result.flagged.push(bill.id);
      const definite = isDefiniteFailure(error);
      try {
        await query`
          UPDATE bill_reminder_sends
             SET status = ${definite ? "failed" : "pending"},
                 attempts = attempts + 1,
                 last_error = ${describeFailure(error)},
                 last_attempt_at = ${nowIso}::timestamptz
           WHERE id = ${sendId}
             AND status = 'pending'
        `;
      } catch {
        // Recording the failure failed too. The row stays 'pending', which the
        // next run still retries with the same key — never a second email.
      }
      continue;
    }

    // 3. Only the provider's acceptance makes a reminder 'sent'.
    try {
      await query`
        UPDATE bill_reminder_sends
           SET status = 'sent',
               provider_message_id = ${messageId},
               sent_at = NOW(),
               last_error = NULL,
               last_attempt_at = ${nowIso}::timestamptz
         WHERE id = ${sendId}
           AND status = 'pending'
      `;
      result.sent++;
    } catch {
      // The provider accepted the email but the result could not be written.
      // Leave the row 'pending' — it did not fail, it is just unrecorded — and
      // flag it. The next run retries with the same stored key, which the
      // provider recognises, so no second email is sent.
      result.failed++;
      result.flagged.push(bill.id);
    }
  }

  return result;
}
