import type { BillingQuery } from "./billingDb";

type Lifecycle = "active" | "blocked" | "ended";
const eventMarker = "docsnap/billing/v1";
const sessionKey = (id: string) => "docsnap:checkout:" + id;
const subscriptionKey = (id: string) => "docsnap:subscription:" + id;
const precedence: Record<Lifecycle, number> = { active: 0, blocked: 1, ended: 2 };

export async function lockBuyerEmail(query: BillingQuery, email: string): Promise<void> {
  await query`SELECT pg_advisory_xact_lock(hashtextextended(${"docsnap:buyer:" + email}, 0))`;
}

async function lockSubscription(query: BillingQuery, id: string): Promise<void> {
  await query`SELECT pg_advisory_xact_lock(hashtextextended(${subscriptionKey(id)}, 0))`;
}

/** Existing rows contain best-effort pre-processing audit data, NOT receipts.
 * An event claims a durable receipt only in its mutation transaction. SQL
 * uniqueness serializes concurrent deliveries, and rollback releases a claim.
 */
export async function claimEvent(query: BillingQuery, id: string, type: string, created: number): Promise<boolean> {
  const payload = JSON.stringify({ marker: eventMarker, created });
  const rows = await query`
    INSERT INTO webhook_events (stripe_event_id, event_type, payload)
    VALUES (${id}, ${type}, ${payload}::jsonb)
    ON CONFLICT (stripe_event_id) DO UPDATE SET
      event_type = EXCLUDED.event_type, payload = EXCLUDED.payload, processed_at = NOW()
    WHERE webhook_events.payload ->> 'marker' IS DISTINCT FROM ${eventMarker}
    RETURNING stripe_event_id
  `;
  return rows.length > 0;
}

export async function claimCheckout(
  query: BillingQuery, id: string, subscriptionId: string | null, created: number,
): Promise<boolean> {
  const payload = JSON.stringify({ subscriptionId, created });
  const rows = await query`
    INSERT INTO webhook_events (stripe_event_id, event_type, payload)
    VALUES (${sessionKey(id)}, 'docsnap.checkout.fulfilled', ${payload}::jsonb)
    ON CONFLICT (stripe_event_id) DO NOTHING RETURNING stripe_event_id
  `;
  return rows.length > 0;
}

interface SubscriptionState { created: number; lifecycle: Lifecycle }

async function subscriptionState(query: BillingQuery, subscriptionId: string): Promise<SubscriptionState | undefined> {
  const rows = await query`
    SELECT payload FROM webhook_events WHERE stripe_event_id = ${subscriptionKey(subscriptionId)}
  `;
  return rows[0]?.payload as SubscriptionState | undefined;
}

/** Stripe does not guarantee delivery order. Serialize lifecycle observations
 * for this subscription; at equal second precision, choose the safer result.
 */
export async function recordLifecycle(
  query: BillingQuery, subscriptionId: string, created: number, lifecycle: Lifecycle,
): Promise<boolean> {
  await lockSubscription(query, subscriptionId);
  const current = await subscriptionState(query, subscriptionId);
  if (current && (
    current.lifecycle === "ended" ||
    current.created > created ||
    (current.created === created && precedence[current.lifecycle] >= precedence[lifecycle])
  )) return false;

  const payload = JSON.stringify({ created, lifecycle });
  await query`
    INSERT INTO webhook_events (stripe_event_id, event_type, payload)
    VALUES (${subscriptionKey(subscriptionId)}, 'docsnap.subscription.watermark', ${payload}::jsonb)
    ON CONFLICT (stripe_event_id) DO UPDATE SET payload = EXCLUDED.payload, processed_at = NOW()
  `;
  return true;
}

export async function subscriptionPermitsCheckout(
  query: BillingQuery, subscriptionId: string | null, created: number,
): Promise<boolean> {
  if (!subscriptionId) return true;
  await lockSubscription(query, subscriptionId);
  const current = await subscriptionState(query, subscriptionId);
  return !current || (current.lifecycle !== "ended" && (current.lifecycle === "active" || current.created < created));
}

/** Historical pending rows may predate subscription receipt metadata. Do not
 * discard these solely because the prior app didn't record a subscription.
 */
export async function checkoutStillEligible(query: BillingQuery, checkoutSessionId: string | null): Promise<boolean> {
  if (!checkoutSessionId) return true;
  const rows = await query`SELECT payload FROM webhook_events WHERE stripe_event_id = ${sessionKey(checkoutSessionId)}`;
  const session = rows[0]?.payload as { subscriptionId: string | null; created: number } | undefined;
  return !session || subscriptionPermitsCheckout(query, session.subscriptionId, session.created);
}
