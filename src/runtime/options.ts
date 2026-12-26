import { frontierBudget, injectBudget } from "../core/config/budgets.ts";
import { parseGenerateSampling } from "../host/sampling.ts";
import { pullScopeFrom } from "../inject/pull.ts";

// Keep the option names here even when a dedicated parser owns the policy.
export const optionKinds = {
  injectBudget: "limit",
  frontierBudget: "limit",
  contradictionSurface: "on",
  notifyBlocked: "on",
  autoCapture: "master",
  captureModel: "model",
  generateOverrides: "sampling",
  captureOptions: "profiles",
  captureRequestTimeoutMs: "deadline",
  captureMax: "limit",
  captureOnCompact: "on",
  captureGuidedRules: "off",
  captureOnSignal: "off",
  captureDelta: "off",
  captureEveryNTurns: "count",
  captureSeatLimit: "count",
  pullOutputChars: "output",
  pullTools: "tools",
} as const;

type Name = keyof typeof optionKinds;
type Options = Record<string, unknown>;

// One insertion, deletion, substitution or adjacent transposition.
function closeName(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length > b.length) return closeName(b, a);
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i) === b.slice(i + 1);
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2))
  );
}

function suggestion(name: string) {
  if (name.length > 32) return;
  const normalized = name.toLowerCase().replace(/[-_]/g, "");
  return Object.keys(optionKinds).find((key) =>
    closeName(normalized, key.toLowerCase()),
  );
}

// Preserve existing finite nonzero budgets, including negative caps that
// suppress injection. Falling back to the default would enable it again.
function limit(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return;
  const n = Number(value);
  return Number.isFinite(n) && n !== 0 ? n : undefined;
}

function integer(value: unknown) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim()))
    return;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

export function checkOptions(raw: Options, invalidProfiles = false) {
  const options: Options = { ...raw };
  const warnings: { option: string; message: string }[] = [];
  function warn(option: string, detail: string) {
    const safe = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(option)
      ? option
      : "<unknown>";
    warnings.push({ option: safe, message: safe + " " + detail });
  }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(optionKinds, key)) {
      const likely = suggestion(key);
      const disable = likely === "autoCapture";
      if (disable) options.autoCapture = false;
      warn(
        key,
        "is unknown." +
          (likely ? " Did you mean " + likely + "?" : "") +
          (disable ? " Auto-capture is off." : " Ignored."),
      );
      delete options[key];
      continue;
    }
    const kind = optionKinds[key as Name];
    switch (kind) {
      case "master":
      case "off":
      case "on":
        if (typeof value !== "boolean") {
          options[key] = kind === "on";
          warn(
            key,
            kind === "master"
              ? "must be a boolean. Auto-capture is off."
              : "must be a boolean. Using " + options[key] + ".",
          );
        }
        break;
      case "limit":
        if (limit(value) === undefined) {
          delete options[key];
          const fallback =
            key === "captureMax"
              ? 3
              : key === "injectBudget"
                ? injectBudget()
                : frontierBudget(limit(raw.injectBudget) ?? injectBudget());
          warn(key, "must be a finite nonzero number. Using " + fallback + ".");
        }
        break;
      case "count":
        if (integer(value) !== undefined) options[key] = Number(value);
        else {
          options[key] = 0;
          warn(
            key,
            "must be a non-negative integer. " +
              (key === "captureSeatLimit"
                ? "The cross-process seat gate is off."
                : "Turn-cadence capture is off."),
          );
        }
        break;
      case "sampling": {
        const parsed = parseGenerateSampling(raw);
        if (parsed.kind === "malformed") {
          delete options[key];
          warn(
            key,
            parsed.message.replace(/^generateOverrides\.?/, "").trim() +
              ". The generate sampling rewrite is off.",
          );
        } else if (parsed.kind === "lock") {
          const fields = (value as { options: Record<string, unknown> })
            .options;
          if (
            Object.keys(value as object).some((k) => k !== "options") ||
            Object.keys(fields).some((k) => !Object.hasOwn(parsed.sampling, k))
          )
            warn(
              key,
              "contains invalid or unsupported fields. Valid sampling fields apply globally.",
            );
        }
        break;
      }
      case "profiles":
        if (invalidProfiles)
          warn(
            key,
            raw.captureModel !== undefined
              ? "contains invalid entries. The pinned capture model bypasses profiles."
              : "contains invalid entries or unsupported paths. Only valid sampling entries apply.",
          );
        break;
      case "output":
      case "tools":
        // pullScopeFrom reports the actual fallback after filtering.
        break;
      // captureModel already reports invalid_model. The timeout parser
      // rejects malformed deadlines at setup rather than ignoring them.
      case "model":
      case "deadline":
        break;
    }
  }
  if (options.autoCapture === false && raw.captureOnCompact === true)
    warn(
      "captureOnCompact",
      "is on but autoCapture is false. Compaction capture stays disabled.",
    );
  const pullScope = pullScopeFrom(options, (message, option) =>
    warnings.push({ option, message }),
  );
  return { options, warnings, pullScope };
}
