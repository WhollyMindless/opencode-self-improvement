import { readEvidenceLog } from "../helpers/logfmt.ts";
import { waitFor } from "../helpers/wait-for.ts";

// Each fixture starts one pass per session. Even a refused candidate must
// reach the completion receipt before we can assert that no row was stored.
export async function waitForCapture(sid: string): Promise<void> {
  await waitFor(
    () =>
      readEvidenceLog().some(
        (event) => event.ev === "capture_lag" && event.session === sid,
      ),
    { message: `capture_lag for ${sid}` },
  );
}
