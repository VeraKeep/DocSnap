/**
 * BillSnap reminder job — fixed clock, injected fake sender, no network.
 *
 * The database is a real Postgres (PGlite) built from src/db-schema.sql, so the
 * send-once guarantee is exercised by the actual UNIQUE (bill_id, due_date)
 * constraint and a real `INSERT … ON CONFLICT DO NOTHING RETURNING`, not by a
 * stub that agrees with the code. Nothing here reaches Resend: the sender is
 * always injected, and the fake models the provider's idempotency (a repeat of
 * a key it has already accepted returns the first message id instead of
 * sending again) so the retry tests prove the real guarantee, not a tautology.
 *
 * The fake's dedupe is a function of TIME, not a permanent set: Resend honours
 * an Idempotency-Key for 24 hours only, so the fake forgets a key once 24 hours
 * have passed on its clock. A test that retries inside the window therefore
 * proves the provider would have deduplicated, and a test that retries after it
 * proves the run must not ask at all.
 */

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import {
  DEDUPE_WINDOW_MS,
  runBillReminders,
  type ReminderEmail,
  type ReminderQuery,
  type ReminderSender,
} from "../src/features/billsnap/reminders";
import {
  getReminderPreference,
  setReminderEmailEnabled,
} from "../src/features/billsnap/reminderPreferences";
import { GET as reminderRunGET } from "../src/routes/api/-billsnap-reminder-run";

const db = new PGlite();

const owner = "user_billsnapreminderfixture";
const ownerEmail = "reminder-fixture@example.invalid";
const noEmailOwner = "user_billsnapnoemailfixture";
const notOptedInOwner = "user_billsnapnooptinfixture";
const notOptedInEmail = "no-opt-in@example.invalid";

/** Fixed clock: 2026-12-01, 09:00 UTC. Every test runs "on" this day. */
const NOW = new Date("2026-12-01T09:00:00.000Z");
/** The next day's run, for the retry tests. */
const NEXT_DAY = new Date("2026-12-02T09:00:00.000Z");
/** 23 hours after NOW: still inside the provider's 24-hour dedupe window. */
const INSIDE_WINDOW = new Date(NOW.getTime() + 23 * 60 * 60 * 1000);
/** 24 hours and one minute after NOW: the window has expired. */
const WINDOW_EXPIRED = new Date(NOW.getTime() + DEDUPE_WINDOW_MS + 60 * 1000);

function statement(parts: TemplateStringsArray, values: unknown[]): string {
  return parts.map((part, i) => (i < values.length ? `${part}$${i + 1}` : part)).join("");
}

const query: ReminderQuery = async (parts, ...values) => {
  const result = await db.query<Record<string, unknown>>(statement(parts, values), values as unknown[]);
  return result.rows;
};

/**
 * The same SQL tag, but statements matching `matcher` throw — the "the provider
 * accepted it and then the write failed" case.
 */
function failingQuery(matcher: RegExp, message: string): ReminderQuery {
  return async (parts, ...values) => {
    if (matcher.test(statement(parts, values))) throw new Error(message);
    const result = await db.query<Record<string, unknown>>(statement(parts, values), values as unknown[]);
    return result.rows;
  };
}

type FakeSender = ReminderSender & {
  /** Emails the provider actually accepted (one per key inside its window). */
  sent: ReminderEmail[];
  /** Every key presented, in order — repeats included. */
  keys: string[];
  /** Set to a provider error to make the next sends fail. */
  failWith: string | null;
};

/**
 * A clock the fake reads, so its dedupe window moves with the run's clock. Each
 * test sets it to the same instant it hands `runBillReminders({ now })`.
 */
function clockAt(start: Date) {
  const state = { now: start };
  return {
    get: () => state.now,
    set: (next: Date) => {
      state.now = next;
    },
  };
}

/**
 * A sender that records what it was asked to send and never touches a network.
 *
 * Its idempotency behaves like Resend's: the same key presented again inside 24
 * hours of the accepted request returns the first message id and sends nothing,
 * and the same key presented after 24 hours is a NEW request — which is exactly
 * why the run must never retry a possibly-accepted send past the window.
 */
function fakeSender(clock: () => Date = () => NOW): FakeSender {
  const sent: ReminderEmail[] = [];
  const keys: string[] = [];
  const accepted = new Map<string, { id: string; at: number }>();
  const sender: FakeSender = {
    sent,
    keys,
    failWith: null,
    async send(email, options) {
      keys.push(options.idempotencyKey);
      if (sender.failWith) throw new Error(sender.failWith);
      const at = clock().getTime();
      const seen = accepted.get(options.idempotencyKey);
      // Inside the window Resend recognises the retry: no second email.
      if (seen && at - seen.at < DEDUPE_WINDOW_MS) return { id: seen.id };
      // Never seen, or the key has expired — this would be a second email.
      const id = `msg_fixture_${sent.length + 1}`;
      accepted.set(options.idempotencyKey, { id, at });
      sent.push(email);
      return { id };
    },
  };
  return sender;
}

async function addUser(
  clerkUserId: string,
  email: string | null,
  options: { optedIn?: boolean; optedOutAt?: string | null } = {},
) {
  await query`
    INSERT INTO users (clerk_user_id, email, reminders_email_opt_in_at,
                       reminders_email_opt_out_at)
    VALUES (
      ${clerkUserId},
      ${email},
      ${options.optedIn === false ? null : "2026-11-30T12:00:00.000Z"}::timestamptz,
      ${options.optedOutAt ?? null}::timestamptz
    )
  `;
}

async function addBill(input: {
  clerkUserId?: string;
  vendor?: string;
  amount?: number;
  dueDate: string;
  leadDays: number | null;
  status?: string;
}) {
  const rows = await query`
    INSERT INTO bills (clerk_user_id, vendor, amount_due, due_date, status, reminder_lead_days)
    VALUES (
      ${input.clerkUserId ?? owner},
      ${input.vendor ?? "Synthetic Power Co"},
      ${input.amount ?? 84.25},
      ${input.dueDate},
      ${input.status ?? "Upcoming"},
      ${input.leadDays}
    )
    RETURNING id
  `;
  return Number(rows[0].id);
}

async function reminderRows() {
  return query`SELECT bill_id, due_date, status, idempotency_key, attempts, last_error,
                      provider_message_id, sent_at, first_attempt_at
                 FROM bill_reminder_sends ORDER BY id`;
}

function run(overrides: Parameters<typeof runBillReminders>[0] = {}) {
  return runBillReminders({ now: NOW, query, apiKey: "re_fixture_not_a_credential", ...overrides });
}

before(async () => {
  await db.exec(await readFile("src/db-schema.sql", "utf8"));
}, { timeout: 30_000 });

beforeEach(async () => {
  await db.exec(
    "DELETE FROM bill_reminder_sends; DELETE FROM bills; DELETE FROM users;",
  );
  await addUser(owner, ownerEmail);
  await addUser(noEmailOwner, null);
});

after(async () => {
  await db.close();
});

describe("BillSnap reminder job", () => {
  test("sends when due for each lead of 0, 1, 3 and 7 days", async () => {
    const sender = fakeSender();
    await addBill({ dueDate: "2026-12-01", leadDays: 0 });
    await addBill({ dueDate: "2026-12-02", leadDays: 1, vendor: "Synthetic Water" });
    await addBill({ dueDate: "2026-12-04", leadDays: 3, vendor: "Synthetic Gas" });
    await addBill({ dueDate: "2026-12-08", leadDays: 7, vendor: "Synthetic Rent" });

    const result = await run({ sender });

    assert.equal(result.candidates, 4);
    assert.equal(result.sent, 4);
    assert.equal(result.failed, 0);
    assert.equal(result.skippedAlreadySent, 0);
    assert.deepEqual(result.flagged, []);
    assert.equal(sender.sent.length, 4);
    assert.deepEqual(
      sender.sent.map((email) => email.to),
      [ownerEmail, ownerEmail, ownerEmail, ownerEmail],
    );
    // The email names the vendor, the amount and the due date — nothing else.
    const water = sender.sent.find((email) => email.subject.includes("Synthetic Water"));
    assert.ok(water, "expected a reminder for the 1-day-lead bill");
    assert.match(water.subject, /Synthetic Water/);
    assert.match(water.subject, /2026-12-02/);
    assert.match(water.text, /\$84\.25/);
    assert.match(water.text, /2026-12-02/);

    const rows = await reminderRows();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.status === "sent" && row.sent_at !== null));
    assert.ok(rows.every((row) => typeof row.provider_message_id === "string"));
    // The key is fixed at claim time to billsnap:<bill_id>:<due_date>.
    assert.ok(
      rows.every(
        (row) => row.idempotency_key === `billsnap:${row.bill_id}:${row.due_date}`,
      ),
    );
    assert.equal(new Set(sender.keys).size, 4, "one key per bill and due date");
  });

  test("does not send early — a bill 2 days out with a 1-day lead waits", async () => {
    const sender = fakeSender();
    await addBill({ dueDate: "2026-12-03", leadDays: 1 });

    const result = await run({ sender });

    assert.equal(result.candidates, 0);
    assert.equal(result.sent, 0);
    assert.equal(sender.sent.length, 0);
    assert.equal((await reminderRows()).length, 0);
  });

  test("does not send when reminder_lead_days is NULL", async () => {
    const sender = fakeSender();
    await addBill({ dueDate: "2026-12-01", leadDays: null });

    const result = await run({ sender });

    assert.equal(result.candidates, 0);
    assert.equal(sender.sent.length, 0);
  });

  test("does not send twice when the job runs again", async () => {
    const sender = fakeSender();
    await addBill({ dueDate: "2026-12-01", leadDays: 0 });

    const first = await run({ sender });
    const second = await run({ sender });

    assert.equal(first.sent, 1);
    assert.equal(second.sent, 0);
    assert.equal(second.skippedAlreadySent, 1);
    assert.equal(sender.sent.length, 1, "the same reminder must not be emailed twice");
    assert.equal((await reminderRows()).length, 1);
  });

  test("a concurrent first run still sends once — the insert wins", async () => {
    const sender = fakeSender();
    await addBill({ dueDate: "2026-12-01", leadDays: 0 });

    // Two runs overlap, exactly as a retried cron invocation would.
    const [a, b] = await Promise.all([run({ sender }), run({ sender })]);

    assert.equal(a.sent + b.sent, 1, "only one of the two runs may send");
    assert.equal(a.skippedAlreadySent + b.skippedAlreadySent, 1);
    assert.equal(sender.sent.length, 1);
    const rows = await reminderRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "sent");
  });

  test("does not send for a Paid or Archived bill", async () => {
    const sender = fakeSender();
    await addBill({ dueDate: "2026-12-01", leadDays: 0, status: "Paid" });
    await addBill({ dueDate: "2026-12-01", leadDays: 0, status: "Archived" });

    const result = await run({ sender });

    assert.equal(result.candidates, 0);
    assert.equal(sender.sent.length, 0);
  });

  test("does not send when the user has no email — counted, not crashed", async () => {
    const sender = fakeSender();
    await addBill({ clerkUserId: noEmailOwner, dueDate: "2026-12-01", leadDays: 0 });
    await addBill({ dueDate: "2026-12-01", leadDays: 0, vendor: "Synthetic Other" });

    const result = await run({ sender });

    assert.equal(result.candidates, 2);
    assert.equal(result.skippedNoEmail, 1);
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 0);
    assert.deepEqual(result.flagged, [], "an opted-in user with no address is not a failure");
    assert.equal(sender.sent.length, 1);
    assert.equal((await reminderRows()).length, 1);
  });

  test("a sender failure keeps a failed row that never looks sent", async () => {
    const billId = await addBill({ dueDate: "2026-12-01", leadDays: 0 });

    const sender = fakeSender();
    sender.failWith = "Resend rejected the reminder: HTTP 503 (service_unavailable)";
    const failing = await run({ sender });

    assert.equal(failing.sent, 0);
    assert.equal(failing.failed, 1);
    assert.deepEqual(failing.flagged, [billId], "the response names the bill that failed");

    const rows = await reminderRows();
    assert.equal(rows.length, 1, "a failed attempt must leave a trace");
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].attempts, 1);
    assert.equal(rows[0].last_error, "HTTP 503 (service_unavailable)");
    assert.equal(rows[0].provider_message_id, null);
    assert.equal(rows[0].sent_at, null);
    assert.equal(rows[0].idempotency_key, `billsnap:${billId}:2026-12-01`);
    assert.ok(
      !String(rows[0].last_error).includes("@"),
      "last_error must never carry a recipient address",
    );
  });

  test("missing RESEND_API_KEY sends nothing and claims nothing", async () => {
    const previous = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    try {
      const sender = fakeSender();
      const billId = await addBill({ dueDate: "2026-12-01", leadDays: 0 });

      const result = await runBillReminders({ now: NOW, query, sender });

      assert.equal(result.candidates, 1);
      assert.equal(result.sent, 0);
      assert.equal(result.failed, 1);
      assert.deepEqual(result.flagged, [billId]);
      assert.match(result.reason ?? "", /RESEND_API_KEY/);
      assert.equal(sender.sent.length, 0);
      assert.equal((await reminderRows()).length, 0, "no key means no claim on the reminder");
    } finally {
      if (previous !== undefined) process.env.RESEND_API_KEY = previous;
    }
  });
});

describe("BillSnap reminder opt-in", () => {
  test("no opt-in → no send, even with a lead set and an email on file", async () => {
    await addUser(notOptedInOwner, notOptedInEmail, { optedIn: false });
    await addBill({
      clerkUserId: notOptedInOwner,
      dueDate: "2026-12-01",
      leadDays: 0,
    });

    const sender = fakeSender();
    const result = await run({ sender });

    assert.equal(result.candidates, 0, "a saved lead is not consent");
    assert.equal(result.sent, 0);
    assert.equal(sender.sent.length, 0);
    assert.equal(sender.keys.length, 0, "nothing was even presented to the provider");
    assert.equal((await reminderRows()).length, 0, "nothing was claimed for a non-opted-in user");
  });

  test("a user who opts in is sent, and the opt-in timestamp is untouched by the run", async () => {
    const billId = await addBill({ dueDate: "2026-12-01", leadDays: 0 });

    const sender = fakeSender();
    const result = await run({ sender });

    assert.equal(result.sent, 1);
    const rows = await query`SELECT reminders_email_opt_in_at FROM users WHERE clerk_user_id = ${owner}`;
    assert.ok(rows[0].reminders_email_opt_in_at, "the opt-in timestamp is set");

    // Opting back out stops the retry path too.
    await query`UPDATE users SET reminders_email_opt_in_at = NULL WHERE clerk_user_id = ${owner}`;
    await query`UPDATE bills SET status = 'Upcoming' WHERE id = ${billId}`;
    await query`UPDATE bill_reminder_sends SET status = 'failed' WHERE bill_id = ${billId}`;
    const after = await run({ sender, now: NEXT_DAY });
    assert.equal(after.candidates, 0);
    assert.equal(after.sent, 0);
    assert.equal(sender.sent.length, 1);
  });
});

describe("BillSnap reminder opt-out", () => {
  test("a deliberate no is recorded and is not the same as never asked", async () => {
    // never asked: both columns null
    await addUser("user_billsnapneverasked", "never-asked@example.invalid", {
      optedIn: false,
    });
    const neverAsked = await getReminderPreference("user_billsnapneverasked", { query });
    assert.equal(neverAsked.emailEnabled, false);
    assert.equal(neverAsked.optInAt, null);
    assert.equal(neverAsked.optOutAt, null);

    // opted out: the opt-in is cleared and the "no" is stamped
    const optedOut = await setReminderEmailEnabled(owner, false, { query, now: NOW });
    assert.equal(optedOut.emailEnabled, false);
    assert.equal(optedOut.optInAt, null);
    assert.equal(optedOut.optOutAt, NOW.toISOString());

    // opted back in: on again, and the old "no" no longer stands
    const back = await setReminderEmailEnabled(owner, true, { query, now: NEXT_DAY });
    assert.equal(back.emailEnabled, true);
    assert.equal(back.optInAt, NEXT_DAY.toISOString());
    assert.equal(back.optOutAt, null);
  });

  test("opt-in then opt-out → no send, and the run does not re-enable it", async () => {
    const billId = await addBill({ dueDate: "2026-12-01", leadDays: 0 });

    const on = await setReminderEmailEnabled(owner, true, { query, now: NOW });
    assert.equal(on.emailEnabled, true);

    const sender = fakeSender();
    const first = await run({ sender });
    assert.equal(first.sent, 1);
    assert.equal(sender.sent.length, 1);

    const off = await setReminderEmailEnabled(owner, false, { query, now: NEXT_DAY });
    assert.equal(off.emailEnabled, false);
    assert.equal(off.optInAt, null);
    assert.equal(off.optOutAt, NEXT_DAY.toISOString());

    // Make the row a retry candidate: without consent the retry must not fire.
    await query`UPDATE bill_reminder_sends SET status = 'failed' WHERE bill_id = ${billId}`;

    const after = await run({ sender, now: NEXT_DAY });
    assert.equal(after.candidates, 0, "an explicit opt-out removes the user from the run");
    assert.equal(after.sent, 0);
    assert.equal(sender.sent.length, 1, "no email was sent after the opt-out");
    assert.equal((await reminderRows())[0].status, "failed", "the row was not retried");

    // The run wrote nothing to the consent columns: the opt-out still stands.
    const still = await getReminderPreference(owner, { query });
    assert.equal(still.emailEnabled, false);
    assert.equal(still.optInAt, null);
    assert.equal(still.optOutAt, NEXT_DAY.toISOString());
  });

  test("an opted-out user is sent nothing, and nothing is claimed for them", async () => {
    await addUser(notOptedInOwner, notOptedInEmail, {
      optedIn: false,
      optedOutAt: "2026-11-29T12:00:00.000Z",
    });
    await addBill({ clerkUserId: notOptedInOwner, dueDate: "2026-12-01", leadDays: 0 });

    const sender = fakeSender();
    const result = await run({ sender });

    assert.equal(result.candidates, 0);
    assert.equal(result.sent, 0);
    assert.equal(sender.keys.length, 0);
    assert.equal((await reminderRows()).length, 0);
  });
});

describe("BillSnap reminder retry", () => {
  test("a temporary failure retries the next day while the bill is still due", async () => {
    // Due 2026-12-05 with a 4-day lead: the lead day is today, 2026-12-01.
    const billId = await addBill({ dueDate: "2026-12-05", leadDays: 4 });

    const sender = fakeSender();
    sender.failWith = "Resend rejected the reminder: HTTP 429 (rate_limit_exceeded)";
    const leadDay = await run({ sender });

    assert.equal(leadDay.sent, 0);
    assert.equal(leadDay.failed, 1);
    assert.deepEqual(leadDay.flagged, [billId]);
    const failedRow = (await reminderRows())[0];
    assert.equal(failedRow.status, "failed");
    assert.equal(failedRow.attempts, 1);
    assert.equal(failedRow.last_error, "HTTP 429 (rate_limit_exceeded)");
    const firstKey = sender.keys[0];

    // The lead day is over, but the bill is still unpaid and not yet due: the
    // next day's run retries it rather than losing the reminder.
    sender.failWith = null;
    const nextDay = await run({ sender, now: NEXT_DAY });

    assert.equal(nextDay.candidates, 1, "a failed reminder is still a candidate");
    assert.equal(nextDay.sent, 1);
    assert.equal(nextDay.failed, 0);
    assert.deepEqual(nextDay.flagged, []);
    assert.equal(sender.sent.length, 1, "exactly one email reached the provider");
    assert.deepEqual(sender.keys, [firstKey, firstKey], "the retry reuses the stored key");

    const rows = await reminderRows();
    assert.equal(rows.length, 1, "the retry updates the row rather than adding one");
    assert.equal(rows[0].status, "sent");
    assert.equal(rows[0].attempts, 1, "the failed attempt stays on the record");
    assert.equal(rows[0].last_error, null);
    assert.equal(rows[0].idempotency_key, firstKey);
  });

  test("a bill paid or archived after a failure is not retried", async () => {
    const paid = await addBill({ dueDate: "2026-12-05", leadDays: 4, vendor: "Synthetic Paid" });
    const archived = await addBill({ dueDate: "2026-12-05", leadDays: 4, vendor: "Synthetic Archived" });

    const sender = fakeSender();
    sender.failWith = "Resend rejected the reminder: HTTP 500";
    const leadDay = await run({ sender });
    assert.equal(leadDay.failed, 2);

    await query`UPDATE bills SET status = 'Paid' WHERE id = ${paid}`;
    await query`UPDATE bills SET status = 'Archived' WHERE id = ${archived}`;

    sender.failWith = null;
    const nextDay = await run({ sender, now: NEXT_DAY });

    assert.equal(nextDay.candidates, 0);
    assert.equal(nextDay.sent, 0);
    assert.equal(sender.sent.length, 0);
    const rows = await reminderRows();
    assert.ok(rows.every((row) => row.status === "failed" && row.sent_at === null));
  });

  test("a bill created after its lead day is not emailed immediately", async () => {
    // Due 2026-12-01 with a 7-day lead: its lead day was 2026-11-24, before the
    // bill existed. No claim row, so nothing fires today.
    await addBill({ dueDate: "2026-12-01", leadDays: 7 });

    const sender = fakeSender();
    const result = await run({ sender });

    assert.equal(result.candidates, 0);
    assert.equal(sender.sent.length, 0);
    assert.equal((await reminderRows()).length, 0);
  });
});

describe("BillSnap reminder idempotency", () => {
  test("accepted-but-unsaved does not duplicate — the same key is retried", async () => {
    const billId = await addBill({ dueDate: "2026-12-05", leadDays: 4 });

    const clock = clockAt(NOW);
    const sender = fakeSender(clock.get);
    // The provider accepts the email; recording that fact fails.
    const brokenWrite = failingQuery(/status = 'sent'/, "synthetic write failure");

    const leadDay = await run({ sender, query: brokenWrite, now: NOW });

    assert.equal(leadDay.sent, 0, "nothing was recorded, so nothing is claimed as sent");
    assert.equal(leadDay.failed, 1);
    assert.deepEqual(leadDay.flagged, [billId]);
    assert.equal(sender.sent.length, 1, "the provider did accept the email");

    const pending = (await reminderRows())[0];
    assert.equal(pending.status, "pending", "the row is left pending, not marked sent or failed");
    assert.equal(pending.provider_message_id, null);

    const firstKey = sender.keys[0];
    assert.equal(firstKey, `billsnap:${billId}:2026-12-05`);

    // A retry INSIDE the 24-hour window, with the stored key: the provider
    // still deduplicates it, so the retry is a success and no second email is
    // sent. (Outside the window the run must not ask at all — see the test
    // below.)
    clock.set(INSIDE_WINDOW);
    const retry = await run({ sender, now: INSIDE_WINDOW });

    assert.equal(retry.sent, 1);
    assert.equal(retry.failed, 0);
    assert.deepEqual(retry.flagged, []);
    assert.deepEqual(retry.needsReview, []);
    assert.equal(sender.keys.length, 2, "the retry presented a key");
    assert.equal(sender.keys[1], firstKey, "and it was the identical stored key");
    assert.equal(sender.sent.length, 1, "only one email was actually sent");

    const rows = await reminderRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "sent");
    assert.equal(rows[0].provider_message_id, "msg_fixture_1");
  });

  test("a possibly-accepted send is NOT resent at 24 hours plus one minute", async () => {
    const billId = await addBill({ dueDate: "2026-12-05", leadDays: 4 });

    const clock = clockAt(NOW);
    const sender = fakeSender(clock.get);
    // The provider accepted the email; the write that records it failed.
    const brokenWrite = failingQuery(/status = 'sent'/, "synthetic write failure");
    const leadDay = await run({ sender, query: brokenWrite, now: NOW });

    assert.equal(leadDay.sent, 0);
    assert.equal(sender.sent.length, 1, "the provider did accept the first email");
    assert.equal(sender.keys.length, 1);

    const pending = (await reminderRows())[0];
    assert.equal(pending.status, "pending", "possibly accepted — the row stays pending");
    assert.ok(pending.first_attempt_at, "the first attempt is recorded");
    const firstKey = sender.keys[0];

    // 24 hours and one minute later the provider has forgotten the key: a retry
    // could deliver a second email. The run must flag it and not resend.
    clock.set(WINDOW_EXPIRED);
    const later = await run({ sender, now: WINDOW_EXPIRED });

    assert.equal(later.candidates, 1);
    assert.equal(later.sent, 0);
    assert.equal(later.failed, 0, "an expired window is not a send failure");
    assert.deepEqual(later.flagged, []);
    assert.deepEqual(later.needsReview, [
      {
        billId,
        reason: "provider may have accepted; dedupe window expired",
      },
    ]);
    assert.equal(sender.keys.length, 1, "the fake was not called a second time");
    assert.equal(sender.sent.length, 1, "exactly one email was ever sent");

    const rows = await reminderRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "pending", "the row is left for the operator, not retried");
    assert.equal(rows[0].idempotency_key, firstKey);
    assert.equal(rows[0].provider_message_id, null);
    assert.equal(rows[0].sent_at, null);
  });

  test("a definite failure is still retried beyond 24 hours", async () => {
    const billId = await addBill({ dueDate: "2026-12-09", leadDays: 8 });

    const clock = clockAt(NOW);
    const sender = fakeSender(clock.get);
    // The provider answered and refused: nothing was sent, so nothing can duplicate.
    sender.failWith = "Resend rejected the reminder: HTTP 503 (service_unavailable)";
    const leadDay = await run({ sender, now: NOW });

    assert.equal(leadDay.failed, 1);
    assert.deepEqual(leadDay.flagged, [billId]);
    assert.deepEqual(leadDay.needsReview, []);
    const failedRow = (await reminderRows())[0];
    assert.equal(failedRow.status, "failed");
    assert.ok(failedRow.first_attempt_at);

    // Three days later — well past the dedupe window — the retry is still safe,
    // because a refusal sent nothing.
    const threeDays = new Date(NOW.getTime() + 3 * 24 * 60 * 60 * 1000);
    clock.set(threeDays);
    sender.failWith = null;
    const retry = await run({ sender, now: threeDays });

    assert.equal(retry.candidates, 1);
    assert.equal(retry.sent, 1);
    assert.equal(retry.failed, 0);
    assert.deepEqual(retry.needsReview, []);
    assert.equal(sender.sent.length, 1);
    assert.deepEqual(sender.keys, [`billsnap:${billId}:2026-12-09`, `billsnap:${billId}:2026-12-09`]);

    const rows = await reminderRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "sent");
  });

  test("a dropped connection leaves the row pending, not failed", async () => {
    const billId = await addBill({ dueDate: "2026-12-05", leadDays: 4 });

    const clock = clockAt(NOW);
    const sender = fakeSender(clock.get);
    // No HTTP status: we do not know whether it went out.
    sender.failWith = "fetch failed";
    const leadDay = await run({ sender, now: NOW });

    assert.equal(leadDay.failed, 1);
    assert.deepEqual(leadDay.flagged, [billId]);
    const row = (await reminderRows())[0];
    assert.equal(row.status, "pending", "possibly accepted, so not a definite failure");
    assert.equal(row.last_error, "send failed");
    assert.equal(row.idempotency_key, `billsnap:${billId}:2026-12-05`);

    // Inside the window the retry is safe, and it reuses the stored key.
    clock.set(INSIDE_WINDOW);
    sender.failWith = null;
    const retry = await run({ sender, now: INSIDE_WINDOW });

    assert.equal(retry.sent, 1);
    assert.deepEqual(sender.keys, [
      `billsnap:${billId}:2026-12-05`,
      `billsnap:${billId}:2026-12-05`,
    ]);
    assert.equal(sender.sent.length, 1);
  });
});

describe("reminder cron route", () => {
  test("401s without the right bearer token, and when CRON_SECRET is unset", async () => {
    const previous = process.env.CRON_SECRET;
    try {
      delete process.env.CRON_SECRET;
      const unset = await reminderRunGET(
        new Request("http://localhost/api/billsnap-reminder-run", {
          headers: { authorization: "Bearer anything" },
        }),
      );
      assert.equal(unset.status, 401, "an unset CRON_SECRET must not be an open door");
      const unsetBody = (await unset.json()) as { code?: string };
      assert.equal(unsetBody.code, "unauthorized");

      process.env.CRON_SECRET = "cron_fixture_secret_not_a_credential";

      const missing = await reminderRunGET(
        new Request("http://localhost/api/billsnap-reminder-run"),
      );
      assert.equal(missing.status, 401);

      const wrong = await reminderRunGET(
        new Request("http://localhost/api/billsnap-reminder-run", {
          headers: { authorization: "Bearer wrong_fixture_token" },
        }),
      );
      assert.equal(wrong.status, 401);

      // Right token → the run executes and returns its counts as JSON.
      const ok = await reminderRunGET(
        new Request("http://localhost/api/billsnap-reminder-run", {
          headers: { authorization: "Bearer cron_fixture_secret_not_a_credential" },
        }),
      );
      assert.equal(ok.status, 200);
      const body = (await ok.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(typeof body.candidates, "number");
      assert.equal(typeof body.sent, "number");
      assert.equal(typeof body.skippedAlreadySent, "number");
      assert.equal(typeof body.skippedNoEmail, "number");
      assert.equal(typeof body.failed, "number");
      assert.ok(Array.isArray(body.flagged), "the response says which bills could not be sent");
      assert.ok(
        Array.isArray(body.needsReview),
        "the response separates possibly-accepted sends the operator must review",
      );
    } finally {
      if (previous === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = previous;
    }
  });
});
