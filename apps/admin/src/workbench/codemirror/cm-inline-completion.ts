import { StateEffect, StateField, type Extension, type Transaction } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  type Command,
  type DecorationSet
} from "@codemirror/view";

import {
  buildAiCompletionRequestInput,
  getAiCompletionLimits,
  isAiInlineCompletionEnabled,
  noteAiInlineTypingActivity,
  streamAiCompletionText
} from "../../ai-inline-completion";
import { getCachedMathPairs } from "../../markdown-math-scanner";
import { getSnippetLanguageFromMathPairs } from "../../snippet-context";
import { positionAt } from "./cm-handle";
import { isCmImeActive, onCmImeSettled } from "./cm-ime-guard";

/**
 * VS Code Copilot-style low-latency AI inline completion ("ghost text") for CodeMirror 6.
 *
 * Low-latency mechanisms:
 * 1. Client-side 64-entry prefix-overlap LRU cache (`AiInlineCompletionCache`):
 *    forward typing or backspace/retyping hits in 0ms without network round-trips.
 * 2. Speculative in-flight stream survival: forward typing on the same line
 *    within 24 chars keeps an already-streaming request alive; if streamed chunks
 *    match the newly typed delta, the remaining suffix renders immediately.
 * 3. Adaptive cadence debounce & mid-word filter: fast trigger (~35% of base
 *    debounce, floored at 45ms) after spaces, punctuation, math/LaTeX delimiters,
 *    and newlines; skips mid-identifier triggers when a word character immediately
 *    follows the caret.
 * 4. Progressive SSE streaming: renders ghost text as soon as the first clean
 *    token chunk arrives instead of waiting for full sequence completion.
 */

export interface AiGhostSuggestion {
  from: number;
  text: string;
}

export const setAiGhostSuggestion = StateEffect.define<AiGhostSuggestion | null>();

interface CompletionCacheEntry {
  language: "markdown" | "latex";
  prevLinesTail: string;
  linePrefix: string;
  lineSuffix: string;
  completion: string;
}

const PREV_LINES_TAIL_CHARS = 256;
const MAX_FORWARD_OVERLAP_CHARS = 48;
const MAX_SPECULATIVE_TYPING_CHARS = 24;

export class AiInlineCompletionCache {
  private readonly entries: CompletionCacheEntry[] = [];

  constructor(private readonly maxEntries = 64) {}

  get size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries.length = 0;
  }

  store(
    language: "markdown" | "latex",
    prevLinesTail: string,
    linePrefix: string,
    lineSuffix: string,
    completion: string
  ): void {
    if (!completion) {
      return;
    }
    const existingIdx = this.entries.findIndex(
      (item) =>
        item.language === language &&
        item.prevLinesTail === prevLinesTail &&
        item.linePrefix === linePrefix &&
        item.lineSuffix === lineSuffix
    );
    if (existingIdx >= 0) {
      this.entries.splice(existingIdx, 1);
    }
    this.entries.unshift({
      language,
      prevLinesTail,
      linePrefix,
      lineSuffix,
      completion
    });
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }
  }

  lookup(
    language: "markdown" | "latex",
    prevLinesTail: string,
    linePrefix: string,
    lineSuffix: string
  ): string | null {
    for (let i = 0; i < this.entries.length; i += 1) {
      const entry = this.entries[i];
      if (
        entry.language !== language ||
        entry.prevLinesTail !== prevLinesTail ||
        entry.lineSuffix !== lineSuffix
      ) {
        continue;
      }
      if (entry.linePrefix === linePrefix) {
        this.promote(i);
        return entry.completion;
      }
      if (
        linePrefix.length > entry.linePrefix.length &&
        linePrefix.length - entry.linePrefix.length <= MAX_FORWARD_OVERLAP_CHARS &&
        linePrefix.startsWith(entry.linePrefix)
      ) {
        const typedDelta = linePrefix.slice(entry.linePrefix.length);
        if (entry.completion.startsWith(typedDelta) && entry.completion.length > typedDelta.length) {
          this.promote(i);
          return entry.completion.slice(typedDelta.length);
        }
      }
    }
    return null;
  }

  private promote(index: number): void {
    if (index <= 0) {
      return;
    }
    const [picked] = this.entries.splice(index, 1);
    this.entries.unshift(picked);
  }
}

export const sharedInlineCompletionCache = new AiInlineCompletionCache(64);

const WORD_CHAR_AFTER_CARET_RE = /^[\p{L}\p{N}_\\]/u;
const FAST_BOUNDARY_BEFORE_CARET_RE = /[\s,.;:?!，。、；：？！)\]}>）】，$=+\-*&|]$/u;

/**
 * Mirrors VS Code Copilot's mid-token suppression: do not auto-trigger ghost
 * text when the caret sits immediately before a word/identifier/LaTeX-command
 * character (manual trigger `Alt+\` still overrides this).
 */
export function shouldSuppressAutoInlineTrigger(
  linePrefix: string,
  lineSuffix: string
): boolean {
  if (lineSuffix.length > 0 && WORD_CHAR_AFTER_CARET_RE.test(lineSuffix[0])) {
    return true;
  }
  if (linePrefix.trim().length === 0 && lineSuffix.trim().length > 0) {
    return true;
  }
  return false;
}

/**
 * Adaptive typing-cadence debounce: triggers fast right after natural phrase,
 * punctuation, whitespace, math, or line boundaries while preserving the full
 * configured debounce during mid-word bursts.
 */
export function computeAdaptiveInlineDebounceMs(
  baseDebounceMs: number,
  linePrefix: string
): number {
  if (baseDebounceMs <= 0) {
    return 0;
  }
  if (linePrefix.length === 0 || FAST_BOUNDARY_BEFORE_CARET_RE.test(linePrefix)) {
    return Math.min(baseDebounceMs, Math.max(45, Math.round(baseDebounceMs * 0.35)));
  }
  return baseDebounceMs;
}

function advanceSuggestionThroughTyping(
  current: AiGhostSuggestion,
  tr: Transaction
): AiGhostSuggestion | null {
  if (!tr.docChanged) {
    return tr.selection ? null : current;
  }
  let changeCount = 0;
  let fromA = 0;
  let toA = 0;
  let insertedText = "";
  tr.changes.iterChanges((fA, tA, _fB, _tB, inserted) => {
    changeCount += 1;
    fromA = fA;
    toA = tA;
    insertedText = inserted.toString();
  });

  if (
    changeCount !== 1 ||
    fromA !== current.from ||
    toA !== current.from ||
    insertedText.length === 0 ||
    !current.text.startsWith(insertedText)
  ) {
    return null;
  }

  const nextFrom = current.from + insertedText.length;
  if (tr.selection && (!tr.selection.main.empty || tr.selection.main.head !== nextFrom)) {
    return null;
  }

  const remaining = current.text.slice(insertedText.length);
  return remaining.length > 0 ? { from: nextFrom, text: remaining } : null;
}

export const aiGhostSuggestionField = StateField.define<AiGhostSuggestion | null>({
  create: () => null,
  update(value, tr) {
    let explicitlySet = false;
    for (const effect of tr.effects) {
      if (effect.is(setAiGhostSuggestion)) {
        value = effect.value;
        explicitlySet = true;
      }
    }
    if (explicitlySet) {
      return value;
    }
    if (value && (tr.docChanged || tr.selection)) {
      return advanceSuggestionThroughTyping(value, tr);
    }
    return value;
  }
});

class AiGhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  override eq(other: AiGhostWidget): boolean {
    return other.text === this.text;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-ai-ghost";

    const lines = this.text.split("\n");
    const firstLine = document.createElement("span");
    firstLine.className = "cm-ai-ghost-text";
    firstLine.textContent = lines[0] ?? "";
    span.appendChild(firstLine);

    const extraLineCount = lines.length - 1;
    if (extraLineCount > 0) {
      const badge = document.createElement("span");
      badge.className = "cm-ai-ghost-badge";
      badge.textContent = `↵ +${extraLineCount} line${extraLineCount > 1 ? "s" : ""} · Tab`;
      span.appendChild(badge);
    }

    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

const aiGhostDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(_decorations, tr) {
    const suggestion = tr.state.field(aiGhostSuggestionField);
    if (!suggestion || suggestion.text.length === 0) {
      return Decoration.none;
    }
    const widget = Decoration.widget({
      side: 1,
      widget: new AiGhostWidget(suggestion.text)
    });
    return Decoration.set([widget.range(suggestion.from)]);
  },
  provide: (field) => EditorView.decorations.from(field)
});

interface InFlightGhostRequest {
  controller: AbortController;
  lineNumber: number;
  prevLinesTail: string;
  baseLinePrefix: string;
  lineSuffix: string;
  language: "markdown" | "latex";
}

interface CaretLineSignature {
  head: number;
  lineNumber: number;
  prevLinesTail: string;
  linePrefix: string;
  lineSuffix: string;
  language: "markdown" | "latex";
}

function extractCaretLineSignature(view: EditorView): CaretLineSignature | null {
  const { state } = view;
  const { main } = state.selection;
  if (!main.empty) {
    return null;
  }
  const head = main.head;
  const line = state.doc.lineAt(head);
  const pos = positionAt(state.doc, head);
  const language = getSnippetLanguageFromMathPairs(
    getCachedMathPairs(),
    pos.lineNumber,
    pos.column
  );
  return {
    head,
    lineNumber: line.number,
    prevLinesTail: state.doc.sliceString(Math.max(0, line.from - PREV_LINES_TAIL_CHARS), line.from),
    linePrefix: state.doc.sliceString(line.from, head),
    lineSuffix: state.doc.sliceString(head, line.to),
    language
  };
}

function canInFlightSurviveForwardEdit(
  inFlight: InFlightGhostRequest,
  sig: CaretLineSignature
): boolean {
  return (
    sig.lineNumber === inFlight.lineNumber &&
    sig.language === inFlight.language &&
    sig.prevLinesTail === inFlight.prevLinesTail &&
    sig.lineSuffix === inFlight.lineSuffix &&
    sig.linePrefix.startsWith(inFlight.baseLinePrefix) &&
    sig.linePrefix.length - inFlight.baseLinePrefix.length <= MAX_SPECULATIVE_TYPING_CHARS
  );
}

const aiGhostTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();
const aiGhostInFlight = new WeakMap<EditorView, InFlightGhostRequest>();

function clearAiGhostTimer(view: EditorView): void {
  const pendingTimer = aiGhostTimers.get(view);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    aiGhostTimers.delete(view);
  }
}

function abortInFlightGhost(view: EditorView): void {
  const inFlight = aiGhostInFlight.get(view);
  if (inFlight) {
    inFlight.controller.abort();
    aiGhostInFlight.delete(view);
  }
}

export function cancelAiGhostRequest(view: EditorView): void {
  clearAiGhostTimer(view);
  abortInFlightGhost(view);
}

async function requestAiGhost(view: EditorView, force = false): Promise<void> {
  if (!force && !isAiInlineCompletionEnabled()) {
    return;
  }
  if (isCmImeActive(view)) {
    onCmImeSettled(view, () => {
      void requestAiGhost(view, force);
    });
    return;
  }

  const sig = extractCaretLineSignature(view);
  if (!sig) {
    return;
  }

  const existing = view.state.field(aiGhostSuggestionField, false);
  if (!force && existing && existing.from === sig.head && existing.text.length > 0) {
    return;
  }

  if (!force && shouldSuppressAutoInlineTrigger(sig.linePrefix, sig.lineSuffix)) {
    return;
  }

  if (!force) {
    const cached = sharedInlineCompletionCache.lookup(
      sig.language,
      sig.prevLinesTail,
      sig.linePrefix,
      sig.lineSuffix
    );
    if (cached) {
      view.dispatch({ effects: setAiGhostSuggestion.of({ from: sig.head, text: cached }) });
      return;
    }
  }

  const fullText = view.state.doc.toString();
  const position = positionAt(view.state.doc, sig.head);
  const input = buildAiCompletionRequestInput(
    fullText,
    sig.head,
    position.lineNumber,
    position.column
  );
  if (input.prefix.trim().length === 0) {
    return;
  }

  // Starting a fresh request supersedes any older speculative stream
  abortInFlightGhost(view);
  const controller = new AbortController();
  const inFlightRecord: InFlightGhostRequest = {
    controller,
    lineNumber: sig.lineNumber,
    prevLinesTail: sig.prevLinesTail,
    baseLinePrefix: sig.linePrefix,
    lineSuffix: sig.lineSuffix,
    language: sig.language
  };
  aiGhostInFlight.set(view, inFlightRecord);

  const tryApplyCandidate = (candidateText: string, isFinal: boolean): void => {
    if (!candidateText || controller.signal.aborted || !view.dom.isConnected) {
      return;
    }
    if (isCmImeActive(view)) {
      return;
    }
    const liveSig = extractCaretLineSignature(view);
    if (!liveSig || !canInFlightSurviveForwardEdit(inFlightRecord, liveSig)) {
      controller.abort();
      return;
    }
    const typedDelta = liveSig.linePrefix.slice(inFlightRecord.baseLinePrefix.length);
    if (typedDelta.length > 0) {
      if (candidateText.length <= typedDelta.length) {
        if (!typedDelta.startsWith(candidateText)) {
          controller.abort();
        }
        return;
      }
      if (!candidateText.startsWith(typedDelta)) {
        controller.abort();
        return;
      }
    }
    const remaining = candidateText.slice(typedDelta.length);
    if (!remaining) {
      return;
    }
    if (!isFinal && remaining.length < 2 && !/\s/.test(remaining)) {
      return;
    }
    // Surviving speculative stream matched the user's forward typing: suppress redundant timer!
    if (typedDelta.length > 0) {
      clearAiGhostTimer(view);
    }
    const curGhost = view.state.field(aiGhostSuggestionField, false);
    if (curGhost && curGhost.from === liveSig.head && curGhost.text === remaining) {
      return;
    }
    view.dispatch({
      effects: setAiGhostSuggestion.of({ from: liveSig.head, text: remaining })
    });
  };

  const completion = await streamAiCompletionText(input, {
    signal: controller.signal,
    onUpdate: (partialText) => {
      tryApplyCandidate(partialText, false);
    }
  });

  if (aiGhostInFlight.get(view) === inFlightRecord) {
    aiGhostInFlight.delete(view);
  }
  if (!completion) {
    return;
  }

  sharedInlineCompletionCache.store(
    inFlightRecord.language,
    inFlightRecord.prevLinesTail,
    inFlightRecord.baseLinePrefix,
    inFlightRecord.lineSuffix,
    completion
  );

  tryApplyCandidate(completion, true);
}

const aiGhostRequestListener = EditorView.updateListener.of((update) => {
  if (!update.docChanged && !update.selectionSet) {
    return;
  }
  // Ignore our own ghost effect transactions
  if (
    !update.docChanged &&
    !update.selectionSet &&
    update.transactions.every((tr) => tr.effects.some((e) => e.is(setAiGhostSuggestion)))
  ) {
    return;
  }

  clearAiGhostTimer(update.view);

  if (
    isCmImeActive(update.view) ||
    update.transactions.some((tr) => tr.isUserEvent("input.type.compose"))
  ) {
    abortInFlightGhost(update.view);
    return;
  }

  if (!update.docChanged) {
    // Pure cursor movement off the in-flight anchor cancels any active stream
    abortInFlightGhost(update.view);
    return;
  }

  // Skip re-triggering right on the transaction that accepted a ghost suggestion
  if (update.transactions.some((tr) => tr.isUserEvent("input.complete"))) {
    abortInFlightGhost(update.view);
    return;
  }

  noteAiInlineTypingActivity();

  const sig = extractCaretLineSignature(update.view);
  const currentInFlight = aiGhostInFlight.get(update.view);
  if (currentInFlight && (!sig || !canInFlightSurviveForwardEdit(currentInFlight, sig))) {
    abortInFlightGhost(update.view);
  }

  if (!sig || !isAiInlineCompletionEnabled()) {
    return;
  }

  // If an existing ghost suggestion already advanced cleanly via forward-typing, no work needed
  const activeGhost = update.state.field(aiGhostSuggestionField, false);
  if (activeGhost && activeGhost.from === sig.head && activeGhost.text.length > 0) {
    return;
  }

  if (shouldSuppressAutoInlineTrigger(sig.linePrefix, sig.lineSuffix)) {
    return;
  }

  // Instant 0ms client-side LRU prefix-overlap cache check (deferred via microtask out of update cycle)
  const cachedHit = sharedInlineCompletionCache.lookup(
    sig.language,
    sig.prevLinesTail,
    sig.linePrefix,
    sig.lineSuffix
  );
  if (cachedHit) {
    const expectedDoc = update.state.doc;
    const expectedHead = sig.head;
    queueMicrotask(() => {
      if (
        !update.view.dom.isConnected ||
        isCmImeActive(update.view) ||
        update.view.state.doc !== expectedDoc ||
        update.view.state.selection.main.head !== expectedHead
      ) {
        return;
      }
      update.view.dispatch({
        effects: setAiGhostSuggestion.of({ from: expectedHead, text: cachedHit })
      });
    });
    return;
  }

  const state = update.state;
  const delayMs = computeAdaptiveInlineDebounceMs(
    getAiCompletionLimits().inlineDebounceMs,
    sig.linePrefix
  );

  aiGhostTimers.set(
    update.view,
    setTimeout(() => {
      aiGhostTimers.delete(update.view);
      if (!update.view.dom.isConnected || isCmImeActive(update.view)) {
        return;
      }
      const current = update.view.state;
      if (current.doc !== state.doc || !current.selection.main.eq(state.selection.main)) {
        return;
      }
      void requestAiGhost(update.view);
    }, delayMs)
  );
});

/**
 * Accepts the active ghost suggestion, inserting the full suggestion text
 * (including multi-line continuations). Returns false when no ghost is active
 * so the Tab chain can fall through to snippets / list indent.
 */
export const acceptAiGhostSuggestion: Command = (view) => {
  const suggestion = view.state.field(aiGhostSuggestionField, false);
  if (!suggestion || suggestion.text.length === 0) {
    return false;
  }
  view.dispatch({
    changes: { from: suggestion.from, insert: suggestion.text },
    effects: setAiGhostSuggestion.of(null),
    selection: { anchor: suggestion.from + suggestion.text.length },
    userEvent: "input.complete"
  });
  return true;
};

/** Accepts only the next word/token of the active ghost suggestion (`Ctrl+Right` / partial accept). */
export const acceptAiGhostNextWord: Command = (view) => {
  const suggestion = view.state.field(aiGhostSuggestionField, false);
  if (!suggestion || suggestion.text.length === 0) {
    return false;
  }
  const match = /^(\s*\S+|\s+)/.exec(suggestion.text);
  const chunk = match ? match[0] : suggestion.text;
  const remaining = suggestion.text.slice(chunk.length);
  view.dispatch({
    changes: { from: suggestion.from, insert: chunk },
    effects: setAiGhostSuggestion.of(
      remaining.length > 0 ? { from: suggestion.from + chunk.length, text: remaining } : null
    ),
    selection: { anchor: suggestion.from + chunk.length },
    userEvent: "input.complete"
  });
  return true;
};

/** Clears the active ghost suggestion; false when none is active. */
export const clearAiGhostSuggestion: Command = (view) => {
  if (!view.state.field(aiGhostSuggestionField, false)) {
    return false;
  }
  view.dispatch({ effects: setAiGhostSuggestion.of(null) });
  return true;
};

/** Manually requests an inline AI ghost suggestion at the current caret (`Alt+\`). */
export const triggerAiGhostSuggestion: Command = (view) => {
  cancelAiGhostRequest(view);
  void requestAiGhost(view, true);
  return true;
};

export function createCmAiInlineCompletionExtension(): Extension {
  return [aiGhostSuggestionField, aiGhostDecorationField, aiGhostRequestListener];
}
