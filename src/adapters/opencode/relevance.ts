const RELEVANCE_METADATA = "ocsiRelevance";
const RELEVANCE_MESSAGE_ID_METADATA = "ocsiRelevanceMessageID";
const LEGACY_INJECTED_METADATA = "ocsiRelevanceInjected";
const GENERATED_PART_METADATA = "ocsiRelevanceGenerated";
const RELEVANCE_START = "<!-- ocsi-relevance-start -->";
const RELEVANCE_END = "<!-- ocsi-relevance-end -->";
const UPDATE_ID = "ocsi-relevance-update";
const UPDATE_METADATA = "ocsiRelevanceUpdate";
const UPDATE_START = "<!-- ocsi-relevance-update-start -->";
const UPDATE_END = "<!-- ocsi-relevance-update-end -->";
const MAX_SESSIONS = 256;
const MAX_PROMPTS = 512;
const MAX_UPDATES = 64;

type GeneratedPartKind = "relevance" | "update";

type MessageRecord = {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  metadata?: unknown;
  [key: string]: unknown;
};

interface RelevanceUpdate {
  /** An assistant/tool anchor alone cannot identify the originating prompt. */
  promptID: string;
  /** Preceding message id or tool result identity. */
  anchor: string;
  /** Messages without an id between the anchor and this update. */
  offset: number;
  text: string;
}

interface SessionDeliveries {
  /** Text sent with each admitted prompt. Empty means it carried none. */
  prompts: Map<string, string>;
  updates: RelevanceUpdate[];
}

/** What each session was sent, so a rebuilt history can repeat it exactly. */
export type RelevanceDeliveries = Map<string, SessionDeliveries>;

function objectRecord(value: unknown): MessageRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as MessageRecord;
}

function metadataOf(message: unknown): MessageRecord | undefined {
  return objectRecord(objectRecord(message)?.metadata);
}

function textOfPart(part: unknown): string | undefined {
  const record = objectRecord(part);
  return record?.type === "text" && typeof record.text === "string"
    ? record.text
    : undefined;
}

function isEligibleAdmission(message: unknown): boolean {
  const record = objectRecord(message);
  const metadata = metadataOf(record);
  const messageID = metadata?.[RELEVANCE_MESSAGE_ID_METADATA];
  return (
    record?.role === "user" &&
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof metadata?.[RELEVANCE_METADATA] === "string" &&
    typeof messageID === "string" &&
    messageID === record.id &&
    Array.isArray(record.content)
  );
}

// OpenCode also sends background completions as unmarked user messages.
// Only a prompt with its own admission marker can own relevance.
export function containsAdmission(messages: unknown, id: string): boolean {
  return (
    Array.isArray(messages) &&
    messages.some((m) => m?.id === id && isEligibleAdmission(m))
  );
}

function latestAdmission(messages: unknown): number {
  return Array.isArray(messages)
    ? messages.findLastIndex(isEligibleAdmission)
    : -1;
}

function relevanceText(text: string): string {
  return `${RELEVANCE_START}\n${text}\n${RELEVANCE_END}`;
}

function updateText(text: string): string {
  return `${UPDATE_START}\n${text}\n${UPDATE_END}`;
}

function isGeneratedPart(part: unknown, kind: GeneratedPartKind): boolean {
  return (
    objectRecord(objectRecord(part)?.metadata)?.[GENERATED_PART_METADATA] ===
    kind
  );
}

function relevancePart(text: string) {
  return {
    type: "text",
    text: relevanceText(text),
    metadata: { [GENERATED_PART_METADATA]: "relevance" },
  };
}

function updatePart(text: string) {
  return {
    type: "text",
    text: updateText(text),
    metadata: { [GENERATED_PART_METADATA]: "update" },
  };
}

function isRelevanceUpdate(message: unknown): boolean {
  const record = objectRecord(message);
  const content = record?.content;
  if (
    record?.id !== UPDATE_ID ||
    record.role !== "user" ||
    metadataOf(record)?.[UPDATE_METADATA] !== true ||
    !Array.isArray(content) ||
    content.length !== 1
  ) {
    return false;
  }
  return isGeneratedPart(content[0], "update");
}

function messageText(message: unknown): string {
  const record = objectRecord(message);
  if (!Array.isArray(record?.content)) return "";
  return record.content
    .filter((part) => !isGeneratedPart(part, "relevance"))
    .map(textOfPart)
    .map((text) => text ?? "")
    .join("\n");
}

export function latestPrompt(messages: unknown) {
  const owner = latestAdmission(messages);
  if (owner < 0 || !Array.isArray(messages)) return;
  const message = messages[owner];
  return { id: message.id as string, text: messageText(message) };
}

// A host can drop the admission metadata. Only the visible user turn
// can receive the system fallback, never a waiting prompt.
export function fallbackPrompt(messages: unknown) {
  if (!Array.isArray(messages)) return;
  const message = messages.findLast(
    (m) => objectRecord(m)?.role === "user" && !isRelevanceUpdate(m),
  );
  if (!message) return;
  return {
    id: typeof message?.id === "string" ? message.id : undefined,
    text: messageText(message),
  };
}

function rememberSession(
  deliveries: RelevanceDeliveries,
  sessionID: string | undefined,
  session: SessionDeliveries,
): SessionDeliveries {
  const key = sessionID ?? "";
  deliveries.delete(key);
  deliveries.set(key, session);
  if (deliveries.size > MAX_SESSIONS)
    deliveries.delete(deliveries.keys().next().value as string);
  return session;
}

/** Compaction ends the delivered history. Nothing sent before it may return. */
export function compactDeliveries(
  deliveries: RelevanceDeliveries,
  sessionID: string | undefined,
): void {
  if (sessionID) deliveries.delete(sessionID);
}

/** Undo this adapter's own edits when a host retries the same array. */
function withoutGenerated(messages: unknown[]): unknown[] {
  return messages
    .filter((message) => !isRelevanceUpdate(message))
    .map((message) => {
      const record = objectRecord(message);
      if (!Array.isArray(record?.content)) return message;
      const content = record.content.filter(
        (part) =>
          !isGeneratedPart(part, "relevance") &&
          !isGeneratedPart(part, "update"),
      );
      return content.length === record.content.length
        ? message
        : { ...record, content };
    });
}

function updateMessage(text: string): MessageRecord {
  return {
    id: UPDATE_ID,
    role: "user",
    metadata: { [UPDATE_METADATA]: true },
    content: [updatePart(text)],
  };
}

// Retained tool results can move when the host trims earlier results.
function anchorFor(message: MessageRecord | undefined): string | undefined {
  if (typeof message?.id === "string") return "message:" + message.id;
  if (message?.role !== "tool" || !Array.isArray(message.content)) return;
  const ids: string[] = [];
  for (const raw of message.content) {
    const part = objectRecord(raw);
    if (part?.type === "tool-result" && typeof part.id === "string" && part.id)
      ids.push(part.id);
  }
  return ids.length ? "tools:" + JSON.stringify(ids) : undefined;
}

function render(
  messages: unknown[],
  owner: number,
  current: string,
  session: SessionDeliveries,
  isLive: (text: string) => boolean,
  canSettleOwner: boolean,
): { outgoing: unknown[]; delivered: boolean } {
  // Only retain deliveries that still belong to the reconstructed history.
  const previous = session.prompts;
  session.prompts = new Map();
  const pending = new Map<string, Map<number, RelevanceUpdate[]>>();
  for (const update of session.updates) {
    const { anchor, offset } = update;
    const byOffset =
      pending.get(anchor) ?? new Map<number, RelevanceUpdate[]>();
    const at = byOffset.get(offset) ?? [];
    at.push(update);
    byOffset.set(offset, at);
    pending.set(anchor, byOffset);
  }
  session.updates = [];
  let promptID: string | undefined;
  const outgoing: unknown[] = [];
  let delivered = !current;
  let shown = "";
  let anchor = "";
  let offset = 0;
  // A notice may follow the owner's first delivery. A confirmed admission
  // or cold resume can settle it, but later updates must stay detached.
  const detached =
    messages.findLastIndex((m) => objectRecord(m)?.role === "user") !== owner;

  // The text a prompt carries. Settled once, then repeated byte for byte.
  const promptText = (message: MessageRecord, index: number): string => {
    const id = message.id as string;
    const sent = previous.get(id);
    if (sent !== undefined && isLive(sent)) {
      session.prompts.set(id, sent);
      return sent;
    }
    const settle =
      index === messages.length - 1 ||
      (detached && canSettleOwner && index === owner && sent === undefined);
    let text = settle ? current : "";
    // Relevance already in the conversation needs no second copy.
    if (text === shown) text = "";
    // An empty delivery still fixes the position of the original prompt.
    if (sent !== undefined || index === owner) session.prompts.set(id, text);
    return text;
  };

  for (const [index, message] of messages.entries()) {
    const record = objectRecord(message);
    const position = anchorFor(record);
    if (position !== undefined) {
      anchor = position;
      offset = 0;
    } else offset++;
    const eligible = isEligibleAdmission(record);
    if (record?.role === "user")
      promptID = eligible ? (record.id as string) : undefined;
    const text = record && eligible ? promptText(record, index) : "";
    if (record && text) {
      shown = text;
      if (shown === current) delivered = true;
      const content = [...(record.content as unknown[]), relevancePart(text)];
      outgoing.push({ ...record, content });
    } else outgoing.push(message);
    const positions = pending.get(anchor);
    const here = positions?.get(offset);
    if (here) {
      positions?.delete(offset);
      for (const update of here) {
        if (update.promptID !== promptID || !isLive(update.text)) continue;
        session.updates.push(update);
        shown = update.text;
        if (shown === current) delivered = true;
        outgoing.push(updateMessage(shown));
      }
    }
  }

  // Changes found after a prompt was sent go last. Editing earlier messages
  // would discard the cached prefix.
  if (!detached && current && current !== shown) {
    if (promptID)
      session.updates.push({ promptID, anchor, offset, text: current });
    outgoing.push(updateMessage(current));
    delivered = true;
  }
  return { outgoing, delivered };
}

/**
 * Hosts rebuild history without earlier context edits. Repeat what this session
 * was sent, then add current relevance only when it differs. `isLive` is the
 * engine's check that the store still backs a text. Without it, only text equal
 * to current relevance is repeated.
 */
export function injectMetadataRelevance(
  rawMessages: unknown,
  current: string | undefined,
  sessionID: string | undefined,
  deliveries: RelevanceDeliveries,
  isLive: (text: string) => boolean = () => false,
  canSettleOwner = false,
): boolean {
  if (!Array.isArray(rawMessages)) return false;
  let outgoing = withoutGenerated(rawMessages);
  let delivered = false;
  const owner = latestAdmission(outgoing);
  if (sessionID && owner < 0) deliveries.delete(sessionID);
  if (sessionID && typeof current === "string" && owner >= 0) {
    const session = rememberSession(
      deliveries,
      sessionID,
      deliveries.get(sessionID) ?? {
        prompts: new Map(),
        updates: [],
      },
    );
    const valid = (text: string) =>
      text === "" || text === current || isLive(text);
    const history = outgoing;
    let result = render(
      history,
      owner,
      current,
      session,
      valid,
      canSettleOwner,
    );
    // Apply eviction to this request as well as to any retry of it. If a
    // removed block was the only copy of current relevance, append it anew.
    if (
      session.prompts.size > MAX_PROMPTS ||
      session.updates.length > MAX_UPDATES
    ) {
      for (const [id, text] of session.prompts) {
        if (session.prompts.size <= MAX_PROMPTS) break;
        if (!text && id !== objectRecord(history[owner])?.id)
          session.prompts.delete(id);
      }
      while (session.prompts.size > MAX_PROMPTS)
        session.prompts.delete(session.prompts.keys().next().value as string);
      if (session.updates.length > MAX_UPDATES)
        session.updates.splice(0, session.updates.length - MAX_UPDATES);
      result = render(history, owner, current, session, valid, canSettleOwner);
    }
    outgoing = result.outgoing;
    delivered = result.delivered;
  }
  rawMessages.length = 0;
  for (const message of outgoing) rawMessages.push(message);
  return delivered;
}

export function setPromptRelevance(
  raw: unknown,
  text: string | undefined,
): void {
  const record = objectRecord(raw);
  if (!record) return;
  const metadata = { ...(metadataOf(record) ?? {}) };
  const messageID = record.messageID;
  delete metadata[LEGACY_INJECTED_METADATA];
  if (text === undefined || typeof messageID !== "string") {
    delete metadata[RELEVANCE_METADATA];
    delete metadata[RELEVANCE_MESSAGE_ID_METADATA];
  } else {
    // Never persist the delivered block. It may include session-only facts.
    metadata[RELEVANCE_METADATA] = "";
    metadata[RELEVANCE_MESSAGE_ID_METADATA] = messageID;
  }
  record.metadata = metadata;
}
