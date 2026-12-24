const RELEVANCE_METADATA = "ocsiRelevance";
const RELEVANCE_INJECTED_METADATA = "ocsiRelevanceInjected";
const RELEVANCE_VALUE_METADATA = "ocsiRelevanceValue";
const RELEVANCE_MESSAGE_ID_METADATA = "ocsiRelevanceMessageID";
const GENERATED_PART_METADATA = "ocsiRelevanceGenerated";
const RELEVANCE_START = "<!-- ocsi-relevance-start -->";
const RELEVANCE_END = "<!-- ocsi-relevance-end -->";
const UPDATE_ID = "ocsi-relevance-update";
const UPDATE_METADATA = "ocsiRelevanceUpdate";
const UPDATE_START = "<!-- ocsi-relevance-update-start -->";
const UPDATE_END = "<!-- ocsi-relevance-update-end -->";

type GeneratedPartKind = "relevance" | "update";

type MessageRecord = {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  metadata?: unknown;
  [key: string]: unknown;
};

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
    typeof metadata?.[RELEVANCE_METADATA] === "string" &&
    typeof messageID === "string" &&
    messageID === record.id &&
    Array.isArray(record.content)
  );
}

function hasAdmissionMetadata(message: unknown): boolean {
  const metadata = metadataOf(message);
  return (
    metadata?.[RELEVANCE_METADATA] !== undefined ||
    metadata?.[RELEVANCE_MESSAGE_ID_METADATA] !== undefined ||
    metadata?.[RELEVANCE_INJECTED_METADATA] !== undefined
  );
}

export function metadataTransport(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  let eligible = false;
  for (const message of messages) {
    if (isEligibleAdmission(message)) {
      eligible = true;
    } else if (hasAdmissionMetadata(message)) {
      return false;
    }
  }
  return eligible;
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
    metadata: {
      [GENERATED_PART_METADATA]: "relevance",
      [RELEVANCE_VALUE_METADATA]: text,
    },
  };
}

function updatePart(text: string) {
  return {
    type: "text",
    text: updateText(text),
    metadata: {
      [GENERATED_PART_METADATA]: "update",
      [RELEVANCE_VALUE_METADATA]: text,
    },
  };
}

function generatedValue(part: unknown): string | undefined {
  if (!isGeneratedPart(part, "relevance")) return undefined;
  const value = objectRecord(objectRecord(part)?.metadata)?.[
    RELEVANCE_VALUE_METADATA
  ];
  return typeof value === "string" ? value : undefined;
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

function removeRelevanceUpdates(messages: MessageRecord[]): number | undefined {
  let insertion: number | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isRelevanceUpdate(messages[index])) {
      insertion = index;
      messages.splice(index, 1);
    }
  }
  return insertion;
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

function latestMetadataUser(messages: unknown): number {
  if (!Array.isArray(messages)) return -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isEligibleAdmission(messages[index])) return index;
  }
  return -1;
}

export function latestPromptText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  const index = latestMetadataUser(messages);
  return index < 0 ? undefined : messageText(messages[index]);
}

function deliveryKey(
  sessionID: string | undefined,
  message: MessageRecord,
): string | undefined {
  return typeof message.id === "string"
    ? `${sessionID ?? ""}:${message.id}`
    : undefined;
}

function rememberDelivery(
  delivered: Map<string, string>,
  key: string | undefined,
  relevance: string,
): void {
  if (!key) return;
  delivered.delete(key);
  delivered.set(key, relevance);
  if (delivered.size > 512) {
    delivered.delete(delivered.keys().next().value as string);
  }
}

function generatedIndexes(content: unknown[]): number[] {
  return content
    .map((part, index) =>
      isGeneratedPart(part, "relevance") ? index : undefined,
    )
    .filter((index): index is number => index !== undefined);
}

function replaceGeneratedParts(
  content: unknown[],
  indexes: number[],
  replacement: ReturnType<typeof relevancePart> | undefined,
): unknown[] {
  const insertion = indexes[0] ?? content.length;
  const withoutGenerated = content.filter(
    (_, index) => !indexes.includes(index),
  );
  return [
    ...withoutGenerated.slice(0, insertion),
    ...(replacement ? [replacement] : []),
    ...withoutGenerated.slice(insertion),
  ];
}

export function injectMetadataRelevance(
  rawMessages: unknown,
  current: string | undefined,
  sessionID: string | undefined,
  delivered: Map<string, string>,
  revalidate = false,
): void {
  if (!Array.isArray(rawMessages)) return;
  const messages = rawMessages as MessageRecord[];
  const updateIndex = removeRelevanceUpdates(messages);
  if (!metadataTransport(rawMessages)) return;
  const latest = latestMetadataUser(messages);
  let appendUpdate = false;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!isEligibleAdmission(message)) continue;
    const content = [...(message.content as unknown[])];
    const metadata = metadataOf(message) ?? {};
    const key = deliveryKey(sessionID, message);
    const indexes = generatedIndexes(content);
    const generated = indexes.length
      ? content[indexes[indexes.length - 1]]
      : undefined;
    const previous = key ? delivered.get(key) : undefined;
    const injected = metadata[RELEVANCE_INJECTED_METADATA];
    const admitted = metadata[RELEVANCE_METADATA];
    const admittedText = typeof admitted === "string" ? admitted : undefined;
    const prior: string | undefined = generated
      ? generatedValue(generated)
      : (previous ?? (typeof injected === "string" ? injected : admittedText));
    const hasDeliveryEvidence =
      previous !== undefined ||
      indexes.length > 0 ||
      typeof injected === "string" ||
      index + 1 < messages.length;
    const isLatest = index === latest;
    let nextContent = content;
    let nextMetadata = metadata;
    let nextInjected = prior;
    let changed = false;

    if (
      hasDeliveryEvidence &&
      indexes.length > 0 &&
      typeof current === "string" &&
      prior !== current &&
      (revalidate || current.length === 0)
    ) {
      const replaceLatest = isLatest && current.length > 0;
      nextContent = replaceGeneratedParts(
        content,
        indexes,
        replaceLatest ? relevancePart(current) : undefined,
      );
      const injectedValue = replaceLatest ? current : "";
      nextMetadata = {
        ...metadata,
        [RELEVANCE_INJECTED_METADATA]: injectedValue,
      };
      nextInjected = injectedValue;
      changed = true;
    } else if (
      isLatest &&
      !hasDeliveryEvidence &&
      typeof current === "string"
    ) {
      nextInjected = current;
      nextMetadata = { ...metadata, [RELEVANCE_INJECTED_METADATA]: current };
      if (current.length > 0) {
        nextContent = [...content, relevancePart(current)];
      }
      changed = true;
    } else if (isLatest && typeof current === "string") {
      if (indexes.length === 0) {
        if (typeof injected === "string" && injected !== current) {
          nextMetadata = {
            ...metadata,
            [RELEVANCE_INJECTED_METADATA]: current,
          };
          nextInjected = current;
          changed = true;
        }
        appendUpdate = current.length > 0;
      } else if (prior !== current) {
        appendUpdate = current.length > 0;
      }
    }

    if (changed) {
      messages[index] = {
        ...message,
        content: nextContent,
        metadata: nextMetadata,
      };
      rememberDelivery(delivered, key, nextInjected ?? "");
    } else if (
      isLatest &&
      typeof current === "string" &&
      indexes.length === 0
    ) {
      rememberDelivery(delivered, key, current);
    }
  }

  if (appendUpdate && typeof current === "string" && current.length > 0) {
    const latestKey =
      latest >= 0 ? deliveryKey(sessionID, messages[latest]) : undefined;
    const update = {
      id: UPDATE_ID,
      role: "user",
      metadata: { [UPDATE_METADATA]: true },
      content: [updatePart(current)],
    };
    if (updateIndex === undefined || updateIndex <= latest)
      messages.push(update);
    else messages.splice(Math.min(updateIndex, messages.length), 0, update);
    rememberDelivery(delivered, latestKey, current);
  }
}

export function setPromptRelevance(
  raw: unknown,
  text: string | undefined,
): void {
  const record = objectRecord(raw);
  if (!record) return;
  const metadata = { ...(metadataOf(record) ?? {}) };
  const messageID = record.messageID;
  delete metadata[RELEVANCE_INJECTED_METADATA];
  if (text === undefined || typeof messageID !== "string") {
    delete metadata[RELEVANCE_METADATA];
    delete metadata[RELEVANCE_MESSAGE_ID_METADATA];
  } else {
    metadata[RELEVANCE_METADATA] = text;
    metadata[RELEVANCE_MESSAGE_ID_METADATA] = messageID;
  }
  record.metadata = metadata;
}
