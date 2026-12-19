import type {
  GenerateSampling,
  SessionModelRef,
} from "opencode-self-improvement/host";

type Fields = Record<string, unknown>;

function object(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Only these two containers support dotted leaves. Never walk an arbitrary
// path or let a sampling option replace the prompt, model or tool surface.
const containers = ["generationConfig", "generationConfig.thinkingConfig"];
const reserved = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "model",
  "messages",
  "input",
  "prompt",
  "system",
  "contents",
  "systemInstruction",
  "tools",
  "tool_choice",
  "toolConfig",
  "stream",
  "generationConfig",
  "thinkingConfig",
]);

function supported(key: string) {
  const dot = key.lastIndexOf(".");
  const leaf = key.slice(dot + 1);
  return (
    leaf.trim() &&
    !reserved.has(leaf) &&
    (dot === -1 || containers.includes(key.slice(0, dot)))
  );
}

/** Parse once per host. Both the route and the wire hook use the same entries. */
export function parseCaptureOptions(options?: Fields) {
  const entries = new Map<string, Fields>();
  const raw = options?.captureOptions;
  if (raw === undefined || options?.captureModel !== undefined) return entries;
  let invalid = !object(raw);
  for (const [ref, vars] of Object.entries(object(raw) ? raw : {})) {
    const slash = ref.indexOf("/");
    if (
      slash < 1 ||
      !ref.slice(0, slash).trim() ||
      !ref.slice(slash + 1).trim() ||
      !object(vars)
    ) {
      invalid = true;
      continue;
    }
    const fields = Object.entries(vars).filter(([key]) => supported(key));
    if (fields.length !== Object.keys(vars).length) invalid = true;
    if (fields.length) entries.set(ref, Object.fromEntries(fields));
  }
  if (invalid)
    console.warn(
      "[opencode-self-improvement] captureOptions: ignored invalid entries or unsupported paths. Expected provider/id keys with sampling objects.",
    );
  return entries;
}

export function forModel(
  entries: Map<string, Fields>,
  model?: SessionModelRef,
) {
  if (!model?.providerID || !model.id) return;
  return entries.get(`${model.providerID}/${model.id}`);
}

export function mergeSampling(
  body: Fields,
  vars?: Fields,
  lock?: GenerateSampling,
) {
  const result = { ...body };
  for (const [key, value] of Object.entries(vars ?? {})) {
    if (!key.includes(".")) {
      result[key] = value;
      continue;
    }
    const config = object(result.generationConfig)
      ? result.generationConfig
      : {};
    const leaf = key.slice(key.lastIndexOf(".") + 1);
    if (key.startsWith("generationConfig.thinkingConfig.")) {
      const thinking = object(config.thinkingConfig)
        ? config.thinkingConfig
        : {};
      result.generationConfig = {
        ...config,
        thinkingConfig: { ...thinking, [leaf]: value },
      };
    } else {
      result.generationConfig = {
        ...config,
        [leaf]: leaf === "temperature" ? (lock?.temperature ?? value) : value,
      };
    }
  }
  return { ...result, ...lock };
}
