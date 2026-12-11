/**
 * Server-side Clerk session verification.
 *
 * Every server code path that acts on a user's data must derive the user id
 * from the verified Clerk session — NEVER from client-supplied values
 * (e.g. a `userId` in the request body, query string, or headers). A
 * client-supplied id can be forged by any attacker who knows/guesses another
 * user's id, letting them read, delete, or modify that user's documents.
 *
 * `auth()` verifies the Clerk session (JWT + secret key) and returns the
 * authenticated user's id, or null when the caller is not signed in.
 *
 * Clerk Core 3 (the `@clerk/tanstack-react-start` package) removed the
 * `getAuth(request)` primitive this file used before. `auth()` takes no
 * request: it resolves the session from the TanStack Start request context
 * that `clerkMiddleware()` populates, so it is still Clerk — not the caller —
 * that decides the identity. This app registers no `clerkMiddleware()`, so
 * this path fails closed with Clerk's "clerkMiddleware not configured" error
 * rather than returning an identity; that matches the previous behaviour,
 * where `getAuth(request)` needed a vinxi event context this app never
 * establishes (see the note in src/lib/server-auth.ts).
 */
import { auth } from "@clerk/tanstack-react-start/server";

/**
 * Returns the verified Clerk user id for the current request, or null when
 * the caller is not authenticated.
 *
 * Call with no argument inside a `createServerFn` handler. A plain route
 * handler (e.g. the `/api/share/*` handlers in serve.ts) may still pass its
 * incoming `Request` for call-site compatibility, but Core 3 resolves the
 * session from the request context, not from that argument — it is never used
 * to determine the identity.
 */
export async function getVerifiedUserId(
  req?: Request,
): Promise<string | null> {
  void req;
  const session = await auth();
  return session.userId ?? null;
}
