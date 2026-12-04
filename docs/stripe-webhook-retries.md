# DocSnap Stripe webhook retry rollout

The draft changes code only. It does not change Stripe event subscriptions, Neon schema, production credentials, API versions, or production deployment.

- Signed paid or zero-due checkout completions and paid delayed successes at known DocSnap prices can grant or queue exactly the purchased access. Unpaid and delayed-failed checkouts never grant access. Unknown prices and unresolved identities produce an explicit review outcome and no grant.
- A missing Stripe API key or failed required line-item lookup returns HTTP 503; an explicit successful lookup with no catalog match is a review case. Failed or unconfigured database access also returns HTTP 503 rather than confirming completion.
- The existing webhook_events table stores marked, minimal processed-event, Checkout-session, and subscription-order records. Receipts and billing mutations commit together. Pre-existing full-payload audit rows do not count as completed work. Stripe duplicates do not repeat account mutations. Cancelled subscriptions observed by this version cannot be restored by stale checkout events on the same subscription.
- Existing email-based pending grants stay pending on rollback. Older pending reconciliation is isolated from a new direct grant; a retry resumes outstanding reconciliation without replaying the grant.
- This is not a redesign of overlapping independent subscriptions that grant the same account flags, automatic restoration on invoice recovery, or a migration of historical Stripe subscription state. It does not infer historical cancellations from pre-change audit logs. Review affected historic orders before manually replaying old events.

## Release checks (non-production first)

1. Run `bun install --frozen-lockfile`, `bun run test:billing-webhook`, and the standard build. The billing tests use synthetic signed events and the checked-in schema in isolated Postgres-in-WASM, not real payments.
2. Verify the sandbox endpoint can connect to a **separate** Neon database over the existing Neon driver's interactive WebSocket connection under the Vercel Node runtime. Confirm existing webhook_events and pending_entitlements tables are present. Observe round-trip and timeout behavior with test events. Do not point preview at production data.
3. In a separate Stripe sandbox, verify the endpoint has the right signing secret, has access to retrieve Checkout line items if required, and receives completed, delayed success/failure, and relevant subscription events. Use separate sandbox credentials. Exercise initial payment, proper retry delivery, two simultaneous deliveries, a cancellation, and a first-sign-in reconciliation.
4. Do not send unreviewed historical redeliveries or turn on delayed payment methods as part of this code release. When approved, watch Stripe event delivery counts and timed-out processing after rollout; use event IDs for investigation, never raw payloads or keys.
