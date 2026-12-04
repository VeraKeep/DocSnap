/** Signed Stripe payments and subscription notifications. Apply changes and
 * record completion together, so Stripe can retry transient failures safely.
 */
import Stripe from "stripe";
import { withBillingTransaction, type BillingQuery, type BillingTransaction } from "../../billingDb";
import {
  claimCheckout, claimEvent, lockBuyerEmail, recordLifecycle, subscriptionPermitsCheckout,
} from "../../billingReceipts";
import { findUserByEmail, findUserByStripeCustomerId } from "../../subscription";
import {
  applyEntitlementToUser, enqueuePendingEntitlement, isKnownEntitlementPrice, reconcilePendingEntitlements,
} from "../../entitlements";
import { revokeSubscriptionEntitlement, subscriptionPriceId } from "../../revokeEntitlement";

export { revokeSubscriptionEntitlement };

const json = (status: number, body: object): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type GetPrice = (session: Stripe.Checkout.Session) => Promise<string | undefined>;
interface WebhookOptions {
  signingSecret: string | undefined;
  transaction: BillingTransaction;
  getCheckoutPriceId: GetPrice;
}

function objectId(value: string | { id: string } | null | undefined): string | null {
  return typeof value === "string" ? value || null : value?.id || null;
}

type Outcome = "ignored" | "duplicate" | "unpaid" | "manual-review" | "stale" | "granted" | "queued" | "revoked";
interface CheckoutResult { outcome: Outcome; reconcile?: { email: string; clerkUserId: string } }

export function createStripeWebhook(deps: WebhookOptions) {
  return async (request: Request): Promise<Response> => {
    if (!deps.signingSecret) return json(501, { error: "Stripe webhook not configured" });
    let rawBody: string;
    try {
      rawBody = await request.text();
    } catch {
      return json(400, { error: "Failed to read request body" });
    }

    let event: Stripe.Event;
    try {
      const stripe = new Stripe("signature-verification-only");
      event = await stripe.webhooks.constructEventAsync(rawBody, request.headers.get("stripe-signature") ?? "", deps.signingSecret);
    } catch {
      // Stripe exceptions can include the raw body; do not log them.
      console.warn("[stripe-webhook] Signature verification failed");
      return json(400, { error: "Invalid signature" });
    }

    try {
      let outcome: Outcome;
      switch (event.type) {
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded": {
          const session = event.data.object;
          if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
            outcome = "unpaid";
            break;
          }

          const result = await prepareAndProcessCheckout(event, session, deps);
          outcome = result.outcome;
          // Reconcile older purchases in a separate transaction: their locks
          // need not be held while committing this Checkout's direct grant.
          // The signed event can retry this step even if the grant is done.
          if (result.reconcile) {
            const { email, clerkUserId } = result.reconcile;
            await deps.transaction((query) => reconcilePendingEntitlements(email, clerkUserId, query));
          }
          break;
        }
        case "checkout.session.async_payment_failed":
          outcome = "unpaid";
          break;
        case "customer.subscription.deleted":
        case "customer.subscription.updated":
          outcome = await deps.transaction(async (query) => {
            if (!await claimEvent(query, event.id, event.type, event.created)) return "duplicate";
            return processSubscription(query, event);
          });
          break;
        default:
          outcome = "ignored";
      }

      if (outcome === "manual-review") {
        console.warn("[stripe-webhook] Payment notification needs review", { eventId: event.id, type: event.type });
      }
      return json(200, { received: true, outcome });
    } catch {
      // Intentionally leave sensitive payloads, account IDs, and errors out of
      // logs. The Stripe event ID is enough to trace the failed delivery.
      console.error("[stripe-webhook] Retryable processing failure", { eventId: event.id, type: event.type });
      return json(503, { received: false, error: "Billing processing temporarily unavailable" });
    }
  };
}

export async function POST(request: Request): Promise<Response> {
  return createStripeWebhook({
    signingSecret: process.env.STRIPE_WEBHOOK_SECRET,
    transaction: withBillingTransaction,
    getCheckoutPriceId,
  })(request);
}

async function prepareAndProcessCheckout(
  event: { id: string; type: string; created: number },
  session: Stripe.Checkout.Session,
  deps: WebhookOptions,
): Promise<CheckoutResult> {
  const email = session.customer_details?.email ?? session.customer_email ?? null;
  const clientRef = session.client_reference_id;
  const directlyIdentified = clientRef && /^user_[A-Za-z0-9_]+$/.test(clientRef) ? clientRef : null;
  if (!session.id || (!directlyIdentified && !email)) return { outcome: "manual-review" };

  const price = session.metadata?.price_id || session.line_items?.data?.[0]?.price?.id
    || await deps.getCheckoutPriceId(session);
  if (!isKnownEntitlementPrice(price)) return { outcome: "manual-review" };

  const subscriptionId = objectId(session.subscription);
  const stripeCustomerId = objectId(session.customer);
  return deps.transaction<CheckoutResult>(async (query) => {
    // Serialize a buyer's signed checkout with the same email's sign-in queue.
    if (email) await lockBuyerEmail(query, email);
    const emailUser = email ? await findUserByEmail(email, query) : null;
    const clerkUserId = directlyIdentified ?? emailUser;
    // A different billing email is valid on a signed-in checkout, but must
    // not cause unrelated older anonymous purchases to move to that account.
    const reconcile = email && emailUser && clerkUserId === emailUser ? { email, clerkUserId } : undefined;

    if (!await claimEvent(query, event.id, event.type, event.created)) return { outcome: "duplicate", reconcile };
    if (!await subscriptionPermitsCheckout(query, subscriptionId, event.created)) return { outcome: "stale" };
    if (!await claimCheckout(query, session.id, subscriptionId, event.created)) return { outcome: "duplicate", reconcile };
    if (subscriptionId) await recordLifecycle(query, subscriptionId, event.created, "active");

    if (clerkUserId) {
      await applyEntitlementToUser(clerkUserId, price, stripeCustomerId ?? "", query);
      return { outcome: "granted", reconcile };
    }
    if (!email) throw new Error("Missing buyer identity");
    await enqueuePendingEntitlement({ email, priceId: price, stripeCustomerId: stripeCustomerId ?? undefined, checkoutSessionId: session.id }, query);
    return { outcome: "queued" };
  });
}

async function processSubscription(
  query: BillingQuery,
  event: Stripe.CustomerSubscriptionDeletedEvent | Stripe.CustomerSubscriptionUpdatedEvent,
): Promise<Outcome> {
  const subscription = event.data.object;
  const customerId = objectId(subscription.customer);
  if (!subscription.id) return "manual-review";
  const lifecycle = event.type === "customer.subscription.deleted" || subscription.status === "canceled"
    ? "ended"
    : subscription.status === "active" || subscription.status === "trialing"
      ? "active"
      : "blocked";

  if (!await recordLifecycle(query, subscription.id, event.created, lifecycle)) return "stale";
  // Preserve the existing behavior: an active/trialing status update does not
  // invent an entitlement. Only verified checkout payment may grant access.
  if (lifecycle === "active") return "ignored";
  const metadataUser = subscription.metadata?.clerk_user_id;
  const clerkUserId = metadataUser && /^user_[A-Za-z0-9_]+$/.test(metadataUser) ? metadataUser :
    customerId ? await findUserByStripeCustomerId(customerId, query) : null;
  if (!clerkUserId) return "manual-review";
  // Unknown subscription products must not demote an unrelated DocSnap tier.
  if (!isKnownEntitlementPrice(subscriptionPriceId(subscription))) return "manual-review";
  await revokeSubscriptionEntitlement(clerkUserId, subscription, query);
  return "revoked";
}

/** A successful lookup with no matching line item is deliberate review.
 * Configuration/network/Stripe API failures throw and remain retryable.
 */
async function getCheckoutPriceId(session: Stripe.Checkout.Session): Promise<string | undefined> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Stripe checkout lookup is not configured");
  const stripe = new Stripe(key, { apiVersion: "2025-06-30.basil" as Stripe.StripeConfig["apiVersion"], timeout: 5_000, maxNetworkRetries: 0 });
  const items = await stripe.checkout.sessions.listLineItems(session.id, { limit: 1 });
  return items.data[0]?.price?.id;
}
