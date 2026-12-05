import assert from "node:assert/strict";
import { test } from "node:test";
import { readModuleAccessStatus } from "../src/module-entitlement-status";

const id = "synthetic_module_user";
const names = ["garagesnap", "receiptsnap", "billsnap", "homesnap", "contractsnap", "booksnap"] as const;

test("all six paid module checks use the authenticated owner and their own flag", async () => {
  for (const name of names) {
    const outcome = await readModuleAccessStatus(name, id, async (parts, ...values) => {
      assert.equal(parts.join("?"), 
        "SELECT addon_" + name + " AS owned FROM users WHERE clerk_user_id = ? LIMIT 1",
      );
      assert.deepEqual(values, [id]);
      return [{ owned: true }];
    });
    assert.deepEqual(outcome, { configured: true, hasAddon: true });
  }
});

test("confirmed false, null and empty rows remain locked", async () => {
  for (const rows of [[], [{ owned: false }], [{ owned: null }]]) {
    assert.deepEqual(await readModuleAccessStatus("receiptsnap", id, async () => rows),
      { configured: true, hasAddon: false });
  }
});

test("database failure and malformed rows are unavailable and never grant access", async () => {
  assert.deepEqual(await readModuleAccessStatus("billsnap", id, async () => {
    throw new Error("synthetic DB failure");
  }), { configured: false, hasAddon: false });
  for (const rows of [[{}], [{ owned: "true" }]]) {
    assert.deepEqual(await readModuleAccessStatus("billsnap", id, async () => rows),
      { configured: false, hasAddon: false });
  }
});
