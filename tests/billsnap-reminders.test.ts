/**
 * BillSnap reminder job — fixed clock, injected fake sender, no network.
 *
 * The database is a real Postgres (PGlite) built from src/db-schema.sql, so the
 * send-once guarantee is exercised by the actual UNIQUE (bill_id, due_date)
 * constraint and a real `INSERT … ON CONFLICT DO NOTHING RETURNING`, not by a
 * stub that agrees with the code. Nothing here reaches Resend: the sender is
 * always injected.
 */

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import {
  runBillReminders,
  type ReminderEmail,
  type ReminderQuery,
  type ReminderSender,
} from "../src/features/billsnap/reminders";
import { GET as reminderRunGET } from "../src/routes/api/-billsnap-reminder-run";

const db = new PGlite();

const owner = "user_billsnapreminderfixture";
const ownerEmail = "reminder-fixture@example.invalid";
const noEmailOwner = "user_billsnapnoemailfixture";

/** Fixed clock: 2026-12-01, 09:00 UTC. Every test runs "on" this day. */
const NOW = new Date("2026-12-01T09:00:00.000Z");

const query: ReminderQuery = async (parts, ...values) => {
  const stmt = parts
    .map((part, i) => (i < values.length ? `${part}$${i + 1}` : part))
    .join("");
  const result = await db.query<Record<string, unknown>>(stmt, values as unknown[]);
  return result.rows;
};

/** A sender that records what it was asked to send and never touches a network. */
function fakeSender(options: { fail?: boolean } = {}): ReminderSender & {
  sent: ReminderEmail[];
} {
  const sent: ReminderEmail[] = [];
  return {
    sent,
    async send(email) {
      if (options.fail) throw new Error("synthetic provider failure");
      sent.push(email);
      return { id: `msg_fixture_${sent.length}` };
    },
  };
}

async function addUser(clerkUserId: string, email: string | null) {
  await query`INSERT INTO users (clerk_user_id, email) VALUES (${clerkUserId}, ${email})`;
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
  return query`SELECT bill_id, due_date, status, provider_message_id, sent_at FROM bill_reminder_sends ORDER BY id`;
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
    assert.equal(sender.sent.length, 1);
    assert.equal((await reminderRows()).length, 1);
  });

  test("a sender failure leaves no sent row and is retried on the next run", async () => {
    await addBill({ dueDate: "2026-12-01", leadDays: 0 });

    const failing = await run({ sender: fakeSender({ fail: true }) });

    assert.equal(failing.failed, 1);
    assert.equal(failing.sent, 0);
    assert.equal((await reminderRows()).length, 0, "a failed send must leave no row behind");

    const sender = fakeSender();
    const retry = await run({ sender });

    assert.equal(retry.sent, 1);
    assert.equal(retry.failed, 0);
    assert.equal(sender.sent.length, 1);
    const rows = await reminderRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "sent");
  });

  test("missing RESEND_API_KEY sends nothing and claims nothing", async () => {
    const previous = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    try {
      const sender = fakeSender();
      await addBill({ dueDate: "2026-12-01", leadDays: 0 });

      const result = await runBillReminders({ now: NOW, query, sender });

      assert.equal(result.candidates, 1);
      assert.equal(result.sent, 0);
      assert.equal(result.failed, 1);
      assert.match(result.reason ?? "", /RESEND_API_KEY/);
      assert.equal(sender.sent.length, 0);
      assert.equal((await reminderRows()).length, 0, "no key means no claim on the reminder");
    } finally {
      if (previous !== undefined) process.env.RESEND_API_KEY = previous;
    }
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
    } finally {
      if (previous === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = previous;
    }
  });
});
