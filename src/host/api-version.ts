/** Version of the public host/status contract, independent of package releases. */
export const ADAPTER_API_VERSION = "0.1.0";

/** Exact matching while experimental; adapters must supply their own expectation. */
export function assertAdapterApiVersion(required: string): void {
  if (required === ADAPTER_API_VERSION) return;
  const expected =
    typeof required === "string"
      ? JSON.stringify(required)
      : "(missing or invalid)";
  throw new Error(
    `Adapter API mismatch: adapter requires ${expected}; engine provides ${ADAPTER_API_VERSION}. Install the engine release tested by this adapter.`,
  );
}
