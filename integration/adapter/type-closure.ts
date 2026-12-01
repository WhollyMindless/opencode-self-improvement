import type {
  CaptureDisabledReason,
  MemoryCaptureHost,
} from "opencode-self-improvement/host";

const reason: CaptureDisabledReason = "unverified_host_lifetime";
export const capture: Pick<MemoryCaptureHost, "captureDisabledReason"> = {
  captureDisabledReason: reason,
};

// @ts-expect-error Arbitrary diagnostics are not public disabled-reason codes.
export const invalid: CaptureDisabledReason = "unknown_reason";
