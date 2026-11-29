/** Null means the host joins cooperative cleanup without a handler deadline. */
export interface CaptureLifetime {
  readonly shutdownGrantMs: number | null;
  /** Read the installed host's contract, independently of this declaration. */
  verify(): Promise<{ shutdownGrantMs: number | null }>;
}

export async function verifyCaptureLifetime(
  lifetime: CaptureLifetime,
): Promise<void> {
  const grant = lifetime.shutdownGrantMs;
  if (grant !== null && (!Number.isSafeInteger(grant) || grant <= 0))
    throw new Error("Invalid capture shutdown grant");
  const actual = await lifetime.verify();
  if (actual.shutdownGrantMs !== grant)
    throw new Error(
      "Installed host does not match the declared capture shutdown grant",
    );
}
