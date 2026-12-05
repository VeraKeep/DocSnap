export type ModuleAccessState = "loading" | "unavailable" | "locked" | "entitled";

/** A paywall is appropriate only when an available service explicitly denies access. */
export function resolveModuleAccess(result: unknown): Exclude<ModuleAccessState, "loading"> {
  if (!result || typeof result !== "object") return "unavailable";
  if (!("configured" in result) || result.configured !== true) return "unavailable";
  if (!("hasAddon" in result) || typeof result.hasAddon !== "boolean") return "unavailable";
  return result.hasAddon ? "entitled" : "locked";
}
