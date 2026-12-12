import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/**
 * Unified IME (Input Method Editor) composition guard for CodeMirror 6.
 *
 * Why this exists (Microsoft Pinyin / Windows TSF + Live Preview):
 * During Chinese IME composition on Chromium/Electron (`EditContext` is disabled
 * on desktop in CM6), the browser mutates the active DOM TextNode directly
 * (often sharing that TextNode with an adjacent `$` delimiter of `$...$`) and
 * delivers `MutationObserver` records asynchronously. If any timer/rAF callback
 * (`inlineMathVisualMeasurePlugin`, AI ghost completion, float relayout, etc.)
 * dispatches an effect transaction — or if `livePreviewDecorationsField`
 * rebuilds/splits widgets & marks — while TSF has unflushed DOM mutations or is
 * inside the `compositionend` commit micro-window, CM's `findCompositionRange`
 * sees `doc.sliceString != nodeValue`, returns `null`, and overwrites the DOM
 * inside `observer.ignore()`, causing TSF's commit range to eat the adjacent `$`.
 *
 * Guarantees provided here:
 * 1. Zero synchronous `view.dispatch` inside `compositionstart` (only an
 *    in-memory state record is flipped).
 * 2. `isCmImeActive(view)` stays `true` from `compositionstart` until
 *    `IME_SETTLE_MS` after `compositionend` with no active composition, covering
 *    all trailing TSF / `MutationObserver` commit microtasks.
 * 3. Self-heals if the browser drops `compositionend` across `blur`, focus
 *    changes, or IME toggle (`Shift`) so measurement/AI never deadlock.
 */

export const IME_SETTLE_MS = 80;

export const cmImeCompositionSettled = StateEffect.define<null>();

interface ImeViewRecord {
  composingDom: boolean;
  lastComposeAt: number;
  endedAt: number;
  settleTimer: ReturnType<typeof setTimeout> | null;
  settledListeners: Set<() => void>;
}

const imeRecords = new WeakMap<EditorView, ImeViewRecord>();

function getOrCreateRecord(view: EditorView): ImeViewRecord {
  let record = imeRecords.get(view);
  if (!record) {
    record = {
      composingDom: false,
      lastComposeAt: 0,
      endedAt: 0,
      settleTimer: null,
      settledListeners: new Set()
    };
    imeRecords.set(view, record);
  }
  return record;
}

export function isCmImeActive(view: EditorView): boolean {
  const record = imeRecords.get(view);
  if (record) {
    if (record.composingDom || record.settleTimer !== null) {
      return true;
    }
    if (record.endedAt > 0 && Date.now() - record.endedAt < IME_SETTLE_MS) {
      return true;
    }
  }
  if ((view.compositionStarted || view.composing) && view.hasFocus) {
    return true;
  }
  return false;
}

export function onCmImeSettled(view: EditorView, callback: () => void): () => void {
  const record = getOrCreateRecord(view);
  record.settledListeners.add(callback);
  return () => {
    record.settledListeners.delete(callback);
  };
}

/**
 * Tracks whether the state is mid-composition based on transaction userEvents,
 * cleared once `cmImeCompositionSettled` arrives (or a non-compose user edit
 * occurs outside composition). Pure & headlessly testable.
 */
export const cmImeComposingField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(cmImeCompositionSettled)) {
        return false;
      }
    }
    if (tr.isUserEvent("input.type.compose")) {
      return true;
    }
    if (
      value &&
      tr.docChanged &&
      (tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("undo") || tr.isUserEvent("redo")) &&
      !tr.isUserEvent("input.type.compose")
    ) {
      return false;
    }
    return value;
  }
});

const cmImeDomTracker = ViewPlugin.fromClass(
  class {
    private readonly onCompositionStart: () => void;
    private readonly onCompositionEnd: () => void;
    private readonly onBlur: () => void;
    private readonly onPointerDown: () => void;
    private readonly onKeyDown: (event: KeyboardEvent) => void;

    constructor(private readonly view: EditorView) {
      const record = getOrCreateRecord(view);

      this.onCompositionStart = () => {
        record.composingDom = true;
        record.lastComposeAt = Date.now();
        if (record.settleTimer !== null) {
          clearTimeout(record.settleTimer);
          record.settleTimer = null;
        }
      };

      this.onCompositionEnd = () => {
        record.composingDom = false;
        record.endedAt = Date.now();
        if (record.settleTimer !== null) {
          clearTimeout(record.settleTimer);
        }
        const scheduleSettle = () => {
          record.settleTimer = setTimeout(() => {
            if (!view.dom.isConnected) {
              record.settleTimer = null;
              record.settledListeners.clear();
              return;
            }
            if (record.composingDom || (view.hasFocus && (view.compositionStarted || view.composing))) {
              // Another composition began immediately; wait for its end.
              scheduleSettle();
              return;
            }
            record.settleTimer = null;
            view.dispatch({ effects: cmImeCompositionSettled.of(null) });
            const listeners = [...record.settledListeners];
            record.settledListeners.clear();
            for (const listener of listeners) {
              listener();
            }
          }, IME_SETTLE_MS);
        };
        scheduleSettle();
      };

      this.onBlur = () => {
        if (record.composingDom || view.compositionStarted || view.composing) {
          this.onCompositionEnd();
        }
      };

      this.onPointerDown = () => {
        if (record.composingDom && !view.compositionStarted && !view.composing) {
          this.onCompositionEnd();
        }
      };

      this.onKeyDown = (event: KeyboardEvent) => {
        if (
          record.composingDom &&
          !event.isComposing &&
          event.keyCode !== 229 &&
          !view.compositionStarted &&
          !view.composing
        ) {
          this.onCompositionEnd();
        }
      };

      view.contentDOM.addEventListener("compositionstart", this.onCompositionStart, true);
      view.contentDOM.addEventListener("compositionupdate", this.onCompositionStart, true);
      view.contentDOM.addEventListener("compositionend", this.onCompositionEnd, true);
      view.contentDOM.addEventListener("blur", this.onBlur, true);
      view.contentDOM.addEventListener("mousedown", this.onPointerDown, true);
      view.contentDOM.addEventListener("keydown", this.onKeyDown, true);
    }

    update(update: ViewUpdate) {
      const record = imeRecords.get(this.view);
      if (!record || !record.composingDom) {
        return;
      }
      if (this.view.compositionStarted || this.view.composing) {
        return;
      }
      const hasComposeTr = update.transactions.some((tr) => tr.isUserEvent("input.type.compose"));
      if (hasComposeTr) {
        record.lastComposeAt = Date.now();
        return;
      }
      if (update.docChanged || Date.now() - record.lastComposeAt > IME_SETTLE_MS) {
        this.onCompositionEnd();
      }
    }

    destroy() {
      const record = imeRecords.get(this.view);
      if (record?.settleTimer !== null && record?.settleTimer !== undefined) {
        clearTimeout(record.settleTimer);
        record.settleTimer = null;
      }
      if (record) {
        record.composingDom = false;
      }
      record?.settledListeners.clear();
      this.view.contentDOM.removeEventListener("compositionstart", this.onCompositionStart, true);
      this.view.contentDOM.removeEventListener("compositionupdate", this.onCompositionStart, true);
      this.view.contentDOM.removeEventListener("compositionend", this.onCompositionEnd, true);
      this.view.contentDOM.removeEventListener("blur", this.onBlur, true);
      this.view.contentDOM.removeEventListener("mousedown", this.onPointerDown, true);
      this.view.contentDOM.removeEventListener("keydown", this.onKeyDown, true);
    }
  }
);

export const cmImeGuardExtension: Extension = [cmImeComposingField, cmImeDomTracker];
