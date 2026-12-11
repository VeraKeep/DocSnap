/**
 * BillSnap reminder email — the owner's opt-in and opt-out.
 *
 * Consent has exactly one meaning in this product: `users.reminders_email_opt_in_at`
 * is set. The reminder job (./reminders.ts) reads that column and nothing else,
 * so a saved lead, an edited bill or an email address on file can never cause a
 * send.
 *
 * Opt-in and opt-out are both explicit, and they are not the same as silence:
 *
 *   opt_in set,  opt_out null   → on
 *   opt_in null, opt_out set    → off, deliberately (the owner said no)
 *   opt_in null, opt_out null   → off, never asked
 *
 * Turning email on stamps the opt-in and clears the opt-out; turning it off
 * clears the opt-in and stamps the opt-out. Keeping the two columns mutually
 * exclusive is what makes "never asked" distinguishable from "said no", which a
 * single NULL column could not tell apart.
 *
 * NOTHING TURNS THIS ON BY ITSELF — not signup, not a migration, not the
 * reminder run, not a saved lead. Only these functions, called by the owner
 * through the server functions in ./server.ts, write either column.
 */
import { sql as defaultQuery } from "~/db";
import type { ReminderQuery } from "./reminders";

export interface ReminderPreference {
  /** True only when the owner has explicitly turned reminder email on. */
  emailEnabled: boolean;
  /** When they opted in, ISO 8601, or null. */
  optInAt: string | null;
  /** When they deliberately opted out, ISO 8601, or null. */
  optOutAt: string | null;
}

function iso(value: unknown): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The owner's current reminder-email state. Reads only; writes nothing. */
export async function getReminderPreference(
  clerkUserId: string,
  options: { query?: ReminderQuery } = {},
): Promise<ReminderPreference> {
  const query = options.query ?? defaultQuery;
  const rows = await query`
    SELECT reminders_email_opt_in_at, reminders_email_opt_out_at
      FROM users
     WHERE clerk_user_id = ${clerkUserId}
  `;
  const optInAt = iso(rows[0]?.reminders_email_opt_in_at);
  return {
    emailEnabled: optInAt !== null,
    optInAt,
    optOutAt: iso(rows[0]?.reminders_email_opt_out_at),
  };
}

/**
 * Turn reminder email on or off for one owner.
 *
 * `enabled: true`  → stamp the opt-in with `now`, clear any opt-out record.
 * `enabled: false` → clear the opt-in, stamp the opt-out with `now`.
 *
 * The timestamp is taken from the caller's clock (`now`) when one is given and
 * from the process clock otherwise, so a test can pin it.
 */
export async function setReminderEmailEnabled(
  clerkUserId: string,
  enabled: boolean,
  options: { query?: ReminderQuery; now?: Date } = {},
): Promise<ReminderPreference> {
  const query = options.query ?? defaultQuery;
  if (enabled) {
    const nowIso = (options.now ?? new Date()).toISOString();
    await query`
      UPDATE users
         SET reminders_email_opt_in_at = ${nowIso}::timestamptz,
             reminders_email_opt_out_at = NULL
       WHERE clerk_user_id = ${clerkUserId}
    `;
  } else {
    const nowIso = (options.now ?? new Date()).toISOString();
    await query`
      UPDATE users
         SET reminders_email_opt_in_at = NULL,
             reminders_email_opt_out_at = ${nowIso}::timestamptz
       WHERE clerk_user_id = ${clerkUserId}
    `;
  }
  return getReminderPreference(clerkUserId, { query });
}
