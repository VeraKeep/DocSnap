import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import Stripe from "stripe";
import { PGlite } from "@electric-sql/pglite";
import { createStripeWebhook } from "../src/routes/api/-stripe-webhook";
import { reconcilePendingEntitlements } from "../src/entitlements";
import type { BillingQuery, BillingTransaction } from "../src/billingDb";

const signingSecret = "synthetic-signature-fixture-not-a-credential";
const stripe = new Stripe("synthetic-signature-fixture-only");
const allAccess = "price_1UA7fQQf4SDuORrEM1qRWnbE";
const receiptSnap = "price_1U6kfsQf4SDuORrEjRw4yNQN";
const chair = "user_billingfixture";
const email = "billing-fixture@example.invalid";
const customer = "cus_billingfixture";
const chronicle = Math.floor(Date.now() / 1000);

const db = new PGlite();
let failQuery: string | undefined;
let writes = 0;
let lookupFailures = 0;
let fallbackPrice: string | undefined;

const transaction: BillingTransaction = (run) => db.transaction(async (tx) => {
  const query: BillingQuery = async (parts, ...values) => {
    const stmt = parts.map((part, i) => i < values.length ? part + "$" + (i + 1) : part).join("");
    if (failQuery && stmt.includes(failQuery)) {
      failQuery = undefined;
      throw new Error("Synthetic transient database error");
    }
    if (/INSERT INTO users|UPDATE users/.test(stmt)) writes++;
    return (await tx.query<Record<string, unknown>>(stmt, values)).rows;
  };
  return run(query);
});

const handler = createStripeWebhook({
  signingSecret,
  transaction,
  async getCheckoutPriceId() {
    if (lookupFailures-- > 0) throw new Error("Synthetic Stripe outage");
    return fallbackPrice;
  },
});

function checkout(overrides: Record<string, unknown> = {}) {
  return {
    id: "cs_test_fixture", subscription: "sub_billingfixture", customer,
    customer_details: { email }, client_reference_id: chair, payment_status: "paid",
    metadata: { price_id: allAccess },
    ...overrides,
  };
}

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_billingfixture", customer, status: "canceled", metadata: { clerk_user_id: chair },
    items: { data: [{ price: { id: allAccess } }] },
    ...overrides,
  };
}

async function deliver(
  id: string, type: string, object: object, created = chronicle, badSignature = false,
) {
  const payload = JSON.stringify({ id, type, created, object: "event", data: { object } });
  const header = await stripe.webhooks.generateTestHeaderStringAsync({
    payload, secret: badSignature ? "invalid-synthetic-secret" : signingSecret,
  });
  const response = await handler(new Request("http://localhost/api/stripe-webhook", {
    method: "POST", headers: { "stripe-signature": header }, body: payload,
  }));
  const body = await response.json() as { outcome?: string };
  return [response.status, body.outcome];
}

async function user(id = chair) {
  return (await db.query<Record<string, unknown>>("SELECT * FROM users WHERE clerk_user_id = $1", [id])).rows[0];
}
async function eventRow(id: string) {
  return (await db.query<{ payload: Record<string, unknown> }>("SELECT payload FROM webhook_events WHERE stripe_event_id = $1", [id])).rows[0];
}
async function pending() {
  return (await db.query<{ reconciled_for: string | null }>("SELECT reconciled_for FROM pending_entitlements")).rows;
}

describe("signed Stripe webhook on isolated Postgres", () => {
  before(async () => { await db.exec(await readFile("src/db-schema.sql", "utf8")); }, { timeout: 20_000 });
  beforeEach(async () => {
    failQuery = undefined;
    writes = 0;
    lookupFailures = 0;
    fallbackPrice = undefined;
    await db.exec("TRUNCATE webhook_events, pending_entitlements, users RESTART IDENTITY");
  });
  after(async () => { await db.close(); });

  test("rejects invalid signatures and never grants unpaid, failed, or unknown prices", async () => {
    assert.deepEqual(await deliver("evt_bad", "checkout.session.completed", checkout(), chronicle, true), [400, undefined]);
    assert.deepEqual(await deliver("evt_unpaid", "checkout.session.completed", checkout({ payment_status: "unpaid" })), [200, "unpaid"]);
    assert.deepEqual(await deliver("evt_failed", "checkout.session.async_payment_failed", checkout()), [200, "unpaid"]);
    assert.deepEqual(await deliver("evt_unknown", "checkout.session.completed", checkout({ metadata: { price_id: "constructor" } })), [200, "manual-review"]);
    assert.equal(writes, 0);
    assert.equal(await user(), undefined);
    assert.deepEqual(await pending(), []);
  });

  test("missing price after a successful lookup needs review; Stripe outages can retry", async () => {
    lookupFailures = 1;
    const session = checkout({ metadata: null });
    assert.deepEqual(await deliver("evt_lookup", "checkout.session.completed", session), [503, undefined]);
    assert.equal(await eventRow("evt_lookup"), undefined);
    assert.deepEqual(await deliver("evt_missing", "checkout.session.completed", session), [200, "manual-review"]);
    fallbackPrice = receiptSnap;
    assert.deepEqual(await deliver("evt_lookup", "checkout.session.completed", session), [200, "granted"]);
    assert.equal((await user()).addon_receiptsnap, true);
  });

  test("failed mid-bundle writes roll back and do not mark a historical audit row as processed", async () => {
    await db.query("INSERT INTO webhook_events(stripe_event_id,event_type,payload) VALUES ($1,$2,$3)", [
      "evt_legacy", "checkout.session.completed", JSON.stringify({ data: { legacy: true } }),
    ]);
    failQuery = "INSERT INTO users (clerk_user_id, addon_homesnap)";
    assert.deepEqual(await deliver("evt_legacy", "checkout.session.completed", checkout()), [503, undefined]);
    assert.equal(await user(), undefined);
    assert.deepEqual((await eventRow("evt_legacy")).payload, { data: { legacy: true } });
    assert.equal(await eventRow("docsnap:checkout:cs_test_fixture"), undefined);

    assert.deepEqual(await deliver("evt_legacy", "checkout.session.completed", checkout()), [200, "granted"]);
    const granted = await user();
    assert.equal(granted.subscription_status, "family");
    assert.equal(granted.meeting_subscription_status, "personal");
    for (const key of ["receiptsnap", "garagesnap", "homesnap", "contractsnap", "billsnap", "booksnap"]) {
      assert.equal(granted["addon_" + key], true);
    }
    assert.deepEqual((await eventRow("evt_legacy")).payload, { marker: "docsnap/billing/v1", created: chronicle });
    assert.deepEqual(await deliver("evt_legacy", "checkout.session.completed", checkout()), [200, "duplicate"]);
  });

  test("competing completed/async success notifications apply once per session", async () => {
    const responses = await Promise.all([
      deliver("evt_complete", "checkout.session.completed", checkout({ metadata: { price_id: receiptSnap } })),
      deliver("evt_delayed", "checkout.session.async_payment_succeeded", checkout({ metadata: { price_id: receiptSnap } })),
    ]);
    assert.deepEqual(responses.map((r) => r[1]).sort(), ["duplicate", "granted"]);
    assert.equal(writes, 1);
    assert.equal((await user()).addon_receiptsnap, true);
  });

  test("queue insertion and signed-in reconciliation failures leave the purchase retryable", async () => {
    const session = checkout({ client_reference_id: null });
    failQuery = "INSERT INTO pending_entitlements";
    assert.deepEqual(await deliver("evt_queue", "checkout.session.async_payment_succeeded", session), [503, undefined]);
    assert.equal(await eventRow("evt_queue"), undefined);
    assert.deepEqual(await pending(), []);
    assert.deepEqual(await deliver("evt_queue", "checkout.session.async_payment_succeeded", session), [200, "queued"]);
    assert.deepEqual(await pending(), [{ reconciled_for: null }]);

    await db.query("INSERT INTO users (clerk_user_id,email) VALUES ($1,$2)", [chair, email]);
    failQuery = "UPDATE pending_entitlements";
    await assert.rejects(transaction((query) => reconcilePendingEntitlements(email, chair, query)));
    assert.deepEqual(await pending(), [{ reconciled_for: null }]);
    assert.equal((await user()).subscription_status, "free");
    assert.equal(await transaction((query) => reconcilePendingEntitlements(email, chair, query)), 1);
    assert.deepEqual(await pending(), [{ reconciled_for: chair }]);
    assert.equal((await user()).subscription_status, "family");
  });

  test("a retry resumes older-purchase reconciliation without replaying the committed grant", async () => {
    const anonymous = checkout({ client_reference_id: null, id: "cs_test_anonymous", subscription: "sub_old" });
    assert.deepEqual(await deliver("evt_anonymous", "checkout.session.completed", anonymous), [200, "queued"]);
    await db.query("INSERT INTO users (clerk_user_id,email) VALUES ($1,$2)", [chair, email]);
    const paid = checkout({ metadata: { price_id: receiptSnap } });

    failQuery = "UPDATE pending_entitlements";
    assert.deepEqual(await deliver("evt_paid", "checkout.session.completed", paid), [503, undefined]);
    assert.equal((await user()).addon_receiptsnap, true);
    assert.equal((await user()).subscription_status, "free");
    assert.deepEqual(await pending(), [{ reconciled_for: null }]);
    const previous = writes;

    assert.deepEqual(await deliver("evt_paid", "checkout.session.completed", paid), [200, "duplicate"]);
    assert.equal(writes - previous, 8); // Only the prior All Access grant, not the direct add-on again
    assert.equal((await user()).subscription_status, "family");
    assert.deepEqual(await pending(), [{ reconciled_for: chair }]);
  });

  test("revocation storage failure retries; an older same-subscription checkout cannot restore access", async () => {
    assert.deepEqual(await deliver("evt_paid", "checkout.session.completed", checkout(), chronicle - 3), [200, "granted"]);
    failQuery = "INSERT INTO users (clerk_user_id, addon_homesnap)";
    assert.deepEqual(await deliver("evt_cancel", "customer.subscription.deleted", subscription(), chronicle), [503, undefined]);
    assert.equal((await user()).subscription_status, "family");
    assert.equal(await eventRow("evt_cancel"), undefined);

    assert.deepEqual(await deliver("evt_cancel", "customer.subscription.deleted", subscription(), chronicle), [200, "revoked"]);
    assert.deepEqual(await deliver("evt_older", "checkout.session.async_payment_succeeded", checkout({ id: "cs_test_older" }), chronicle - 2), [200, "stale"]);
    assert.equal((await user()).subscription_status, "free");
    assert.equal((await user()).addon_homesnap, false);
  });

  test("a stale lifecycle event cannot revoke a subscription after a fresher active update", async () => {
    assert.deepEqual(await deliver("evt_paid", "checkout.session.completed", checkout(), chronicle - 4), [200, "granted"]);
    assert.deepEqual(await deliver("evt_active", "customer.subscription.updated", subscription({ status: "active" }), chronicle), [200, "ignored"]);
    assert.deepEqual(await deliver("evt_past_due", "customer.subscription.updated", subscription({ status: "past_due" }), chronicle - 1), [200, "stale"]);
    assert.equal((await user()).subscription_status, "family");
  });

  test("cancellation before first sign-in prevents a queued purchase re-grant", async () => {
    const session = checkout({ client_reference_id: null, metadata: { price_id: receiptSnap } });
    assert.deepEqual(await deliver("evt_queued", "checkout.session.completed", session, chronicle - 1), [200, "queued"]);
    assert.deepEqual(await deliver("evt_cancel", "customer.subscription.deleted", subscription({ metadata: {} }), chronicle), [200, "manual-review"]);
    await db.query("INSERT INTO users (clerk_user_id,email) VALUES ($1,$2)", [chair, email]);
    assert.equal(await transaction((query) => reconcilePendingEntitlements(email, chair, query)), 0);
    assert.equal((await user()).addon_receiptsnap, false);
  });

  test("a separate billing email cannot attach another user's older anonymous purchase", async () => {
    const anonymous = checkout({ client_reference_id: null, id: "cs_test_anonymous", subscription: "sub_other" });
    assert.deepEqual(await deliver("evt_anonymous", "checkout.session.completed", anonymous), [200, "queued"]);
    await db.query("INSERT INTO users (clerk_user_id,email) VALUES ('user_other', $1)", [email]);
    assert.deepEqual(await deliver("evt_paid", "checkout.session.completed", checkout({ metadata: { price_id: receiptSnap } })), [200, "granted"]);
    assert.equal((await user()).addon_receiptsnap, true);
    assert.equal((await user()).subscription_status, "free");
    assert.deepEqual(await pending(), [{ reconciled_for: null }]);
  });
});
