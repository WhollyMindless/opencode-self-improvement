import type { SessionModelRef } from "../capture/session-model.ts";
import type { CaptureTranscript } from "./capture.ts";
import type { ToolCallContext } from "./contracts.ts";
import type { SessionIdentity, SessionUsage } from "./observations.ts";

/** One independently observed tool-result copy in the outgoing request. */
export interface ObservedToolResult {
  callID: string;
  tool: string;
  text: string;
}

export interface ToolEvent extends ToolCallContext {
  tool?: string;
}

export interface ToolResultEvent extends ToolEvent {
  args: unknown;
  text: string;
  metadata: Record<string, unknown>;
  /** True means placed, not delivered. A request observation confirms delivery. */
  appendResult(after: string): boolean;
}

export interface ContextEvent {
  sessionID?: string;
  model?: SessionModelRef;
  observedResults: readonly ObservedToolResult[];
  /** Absent when this host cannot accept system context. */
  appendSystem?: (text: string) => void;
  /** Whether a message carries OCSI relevance admission metadata. */
  metadataTransport?: boolean;
  /** Current relevance after this request's epoch refresh. */
  relevance?: string;
  /** Optional receipt after placing the current block in outgoing messages. */
  confirmRelevance?: (block: string) => Promise<void>;
  /**
   * Whether every line of an earlier relevance text is still backed by the
   * store and this session. An adapter must check before repeating one.
   */
  isRelevanceLive?: (text: string) => boolean;
  /**
   * @deprecated Retained for existing adapters. Use isRelevanceLive to
   * check each prior delivery, even when the current epoch did not change.
   */
  revalidateRelevance?: boolean;
  /** Overlapping snapshot that may replay history but cannot select a new turn. */
  replayOnly?: boolean;
  /** This request is the first appearance of a waiting, marked prompt. */
  freshPrompt?: boolean;
  /** Visible user turn, with or without relevance metadata. */
  promptID?: string;
  promptText?: string;
  /** This request rebuilt the current relevance from promptText after a reload. */
  resumedFromPrompt?: boolean;
}

export interface PromptEvent {
  sessionID?: string;
  /** A queued prompt can be admitted before it appears in context. */
  promptID?: string;
  text: string;
  /** Marks a prompt as eligible for relevance in the next context hook. */
  setRelevance?: (text: string | undefined) => void;
}

export interface CompactionEvent {
  sessionID?: string;
  /**
   * Omit for a host's single combined hook. Split hosts prepare the anchor/capture
   * before summarization, then complete bookkeeping/epoch invalidation on success.
   */
  phase?: "prepare" | "complete";
  /** False when the host is only requesting summary anchors. */
  capture?: boolean;
  /** Observe admitted capture for bounded shutdown without delaying compaction. */
  captureStarted?: (work: Promise<void>) => void;
  appendSystem?: (text: string) => void;
  transcript: CaptureTranscript | undefined;
}

export interface LifecycleHandlers {
  beforeTool(event: ToolEvent): Promise<void>;
  afterTool(event: ToolResultEvent): Promise<void>;
  context(event: ContextEvent): Promise<void>;
  prompt(event: PromptEvent): Promise<void>;
  compact(event: CompactionEvent): Promise<void>;
  identity(event: SessionIdentity): void;
  usage(event: SessionUsage): Promise<void>;
  error(error: unknown): void;
}

export interface LifecycleRegistration {
  /**
   * Stops admission synchronously and releases all available hooks once.
   * Already-started handlers finish against their captured delivery surfaces.
   * Running captures can still send requests until `capturesDone` settles.
   * Keep anything that shapes those requests in place until then.
   */
  dispose(capturesDone?: Promise<unknown>): Promise<void>;
}

/** Optional adapter diagnostics, separate from session events and stream failures. */
export interface LifecycleDiagnostics {
  samplingWarning?(reason: "registration_failed" | "signed_request"): void;
}

export interface MemoryLifecycleHost {
  register(
    handlers: LifecycleHandlers & LifecycleDiagnostics,
  ): Promise<LifecycleRegistration>;
}
