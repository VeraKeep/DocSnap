import { describe, expect, test } from "bun:test";
import { resolveModuleAccess } from "../src/lib/module-access-state";

describe("module access", () => {
  test("only an explicit denial from a configured service shows the paywall", () => {
    expect(resolveModuleAccess({ configured: true, hasAddon: false })).toBe("locked");
    expect(resolveModuleAccess({ configured: true, hasAddon: true })).toBe("entitled");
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
      expect(resolveModuleAccess(response)).toBe("unavailable");
    }
  });
});
