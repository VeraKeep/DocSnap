/** Strict, interactive transactions for billing state. No connection means
 * failure, not the empty result used by the site's optional-data query helper.
 * Neon Client uses a WebSocket; Vercel's Node 22 and Bun provide it natively.
 */
import { Client } from "@neondatabase/serverless";

export type BillingQuery = (
  parts: TemplateStringsArray, ...values: unknown[]
) => Promise<Record<string, unknown>[]>;
export type BillingTransaction = <T>(run: (query: BillingQuery) => Promise<T>) => Promise<T>;

export const withBillingTransaction: BillingTransaction = async (run) => {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Billing database is not configured");

  const client = new Client({ connectionString, connectionTimeoutMillis: 5_000 });
  // Query/connection failures reject their promises; handle unsolicited socket
  // errors as well so an idle connection loss cannot crash the process.
  client.on("error", () => console.warn("[billing-db] Database connection closed unexpectedly"));
  let started = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    started = true;
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    // Give the pg client the same positional parameters as the project's
    // tagged-template API. Dynamic values are never interpolated into SQL text.
    const query: BillingQuery = async (parts, ...values) => {
      const statement = parts.map((part, i) => i < values.length ? part + "$" + (i + 1) : part).join("");
      return (await client.query(statement, values)).rows;
    };
    const result = await run(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    if (started) {
      try { await client.query("ROLLBACK"); } catch { /* original failure is authoritative */ }
    }
    throw error;
  } finally {
    await client.end().catch(() => console.warn("[billing-db] Could not close the database connection cleanly"));
  }
};
