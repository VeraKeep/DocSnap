import { strictSql } from "./db";

type Query = typeof strictSql;
const reads = {
  garagesnap: (q: Query, id: string) =>
    q`SELECT addon_garagesnap AS owned FROM users WHERE clerk_user_id = ${id} LIMIT 1`,
  receiptsnap: (q: Query, id: string) =>
    q`SELECT addon_receiptsnap AS owned FROM users WHERE clerk_user_id = ${id} LIMIT 1`,
  billsnap: (q: Query, id: string) =>
    q`SELECT addon_billsnap AS owned FROM users WHERE clerk_user_id = ${id} LIMIT 1`,
  homesnap: (q: Query, id: string) =>
    q`SELECT addon_homesnap AS owned FROM users WHERE clerk_user_id = ${id} LIMIT 1`,
  contractsnap: (q: Query, id: string) =>
    q`SELECT addon_contractsnap AS owned FROM users WHERE clerk_user_id = ${id} LIMIT 1`,
  booksnap: (q: Query, id: string) =>
    q`SELECT addon_booksnap AS owned FROM users WHERE clerk_user_id = ${id} LIMIT 1`,
} as const;

const UNAVAILABLE = { configured: false, hasAddon: false } as const;

/** Read-only UI status, for a user ID verified on the server before calling.
 *  Not a substitute for enforcing ownership in each protected mutation. */
export async function readModuleAccessStatus(
  module: keyof typeof reads,
  verifiedUserId: string,
  query: Query = strictSql,
): Promise<{ configured: boolean; hasAddon: boolean }> {
  try {
    const [row] = await reads[module](query, verifiedUserId);
    if (!row || row.owned === null || typeof row.owned === "boolean") {
      return { configured: true, hasAddon: row?.owned === true };
    }
  } catch {
    // Missing configuration or a failed query is not evidence of no purchase.
  }
  return UNAVAILABLE;
}
