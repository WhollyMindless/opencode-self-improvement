import { normWs } from "../capture/guided-rules.ts";
import type { ToolDeps } from "./deps.ts";

// Long enough for "remember", too long for a stray word such as "the". A
// shorter quote ("yes") still counts when it is the user's whole message.
const MIN_QUOTE_CHARS = 8;

export const UNVERIFIED_QUOTE =
  " Not marked user-stated: could not verify userQuote against this session's user messages.";

const comparable = (text: string) => normWs(text).toLowerCase();

/** Did the user type these words, in one message, ignoring case and spacing? */
export function isUserQuote(
  quote: string,
  messages: readonly string[],
): boolean {
  const words = comparable(quote);
  if (!words) return false;
  return messages
    .map(comparable)
    .some(
      (message) =>
        message === words ||
        (words.length >= MIN_QUOTE_CHARS && message.includes(words)),
    );
}

/**
 * The one check behind the user-stated tag. A host that cannot say what the
 * user typed leaves the memory untagged, facing the ordinary write gate.
 */
export async function userSaid(
  deps: Pick<ToolDeps, "userMessages">,
  sid: string,
  quote: string | undefined,
): Promise<boolean> {
  if (!quote) return false;
  try {
    return isUserQuote(quote, (await deps.userMessages?.(sid)) ?? []);
  } catch {
    return false;
  }
}
