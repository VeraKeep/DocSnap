import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveModuleAccess } from "../src/lib/module-access-state";

describe("module access", () => {
  test("only an explicit denial from a configured service shows the paywall", () => {
    assert.equal(resolveModuleAccess({ configured: true, hasAddon: false }), "locked");
    assert.equal(resolveModuleAccess({ configured: true, hasAddon: true }), "entitled");
  });

  test("unavailable or malformed responses never show the paywall", () => {
    for (const response of [
      null, undefined, false, {},
      { configured: false, hasAddon: false },
      { configured: false, hasAddon: true },
      { configured: true },
      { configured: true, hasAddon: "false" },
      { configured: "true", hasAddon: false },
    ]) {
      assert.equal(resolveModuleAccess(response), "unavailable");
    }
  });
});
