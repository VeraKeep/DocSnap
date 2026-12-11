/**
 * QA preview marker diagnostic — fails closed.
 *
 * The route reads qa_preview_marker through the app's own `sql` from src/db,
 * so that module is mocked here: no database is contacted.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { resolve } from "node:path";

const TOKEN = "qa-token-fixture";
const MARKER = "4cf5b2c8fdf145ff8a3a0e974740305f";

let rows: Record<string, unknown>[] = [];
let failure: Error | null = null;
let queries: string[] = [];

function fakeSql(strings: TemplateStringsArray): Promise<Record<string, unknown>[]> {
  queries.push(strings.join("?"));
  if (failure) return Promise.reject(failure);
  return Promise.resolve(rows);
}

mock.module(resolve(import.meta.dir, "../src/db.ts"), () => ({ sql: fakeSql }));

const { GET } = await import("../src/routes/api/-qa-marker");

function call(authorization?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (authorization !== undefined) headers.authorization = authorization;
  return GET(new Request("http://localhost/api/qa-marker", { headers }));
}

async function body(res: Response): Promise<string> {
  return (await res.text()).trim();
}

beforeEach(() => {
  rows = [{ marker: MARKER }];
  failure = null;
  queries = [];
  process.env.QA_DIAGNOSTIC_TOKEN = TOKEN;
  process.env.QA_PREVIEW_MARKER = MARKER;
});

afterEach(() => {
  delete process.env.QA_DIAGNOSTIC_TOKEN;
  delete process.env.QA_PREVIEW_MARKER;
});

describe("GET /api/qa-marker", () => {
  it("401 when the token variable is not set", async () => {
    delete process.env.QA_DIAGNOSTIC_TOKEN;
    const res = await call(`Bearer ${TOKEN}`);
    expect(res.status).toBe(401);
    expect(await body(res)).toBe('{"ok":false}');
    expect(queries).toHaveLength(0);
  });

  it("401 when the bearer token is wrong or missing", async () => {
    for (const header of [`Bearer wrong-token`, "Bearer ", "", undefined]) {
      const res = await call(header as string | undefined);
      expect(res.status).toBe(401);
      expect(await body(res)).toBe('{"ok":false}');
    }
    expect(queries).toHaveLength(0);
  });

  it("200 {\"ok\":true} when the stored marker matches", async () => {
    const res = await call(`Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(await body(res)).toBe('{"ok":true}');
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("qa_preview_marker");
  });

  it("200 {\"ok\":false} when the stored marker differs", async () => {
    rows = [{ marker: "some-other-database" }];
    const res = await call(`Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(await body(res)).toBe('{"ok":false}');
  });

  it("200 {\"ok\":false} when the query fails", async () => {
    failure = new Error(`connection refused for ${MARKER}`);
    const res = await call(`Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(await body(res)).toBe('{"ok":false}');
  });

  it("exposes GET only", async () => {
    const mod = await import("../src/routes/api/-qa-marker");
    expect(typeof mod.GET).toBe("function");
    expect("POST" in mod).toBe(false);
    expect("PUT" in mod).toBe(false);
    expect("DELETE" in mod).toBe(false);
  });
});
