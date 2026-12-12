import assert from "node:assert/strict";
import test from "node:test";

import { EditorState } from "@codemirror/state";

import {
  buildAiCompletionRequestInput,
  detectSingleLineCompletionContext,
  KV_CACHE_BLOCK_CHARS
} from "../../ai-inline-completion";
import {
  aiGhostSuggestionField,
  AiInlineCompletionCache,
  computeAdaptiveInlineDebounceMs,
  setAiGhostSuggestion,
  shouldSuppressAutoInlineTrigger
} from "./cm-inline-completion";

function createState(doc = "hello world") {
  return EditorState.create({ doc, extensions: [aiGhostSuggestionField] });
}

test("ghost suggestion field starts empty and accepts a set effect", () => {
  const state = createState();
  assert.equal(state.field(aiGhostSuggestionField), null);

  // The set-effect transaction itself must not auto-clear the suggestion.
  const next = state.update({
    effects: setAiGhostSuggestion.of({ from: 5, text: " completion" })
  }).state;
  assert.deepEqual(next.field(aiGhostSuggestionField), { from: 5, text: " completion" });
});

test("document change clears the active suggestion when edit does not match prefix", () => {
  const withGhost = createState().update({
    effects: setAiGhostSuggestion.of({ from: 5, text: " completion" })
  }).state;

  const edited = withGhost.update({ changes: { from: 0, insert: ">" } }).state;
  assert.equal(edited.field(aiGhostSuggestionField), null);

  const mismatchAtCaret = withGhost.update({
    changes: { from: 5, insert: "x" },
    selection: { anchor: 6 }
  }).state;
  assert.equal(mismatchAtCaret.field(aiGhostSuggestionField), null);
});

test("forward typing matching prefix advances ghost suggestion seamlessly without clearing", () => {
  const withGhost = createState("hello").update({
    selection: { anchor: 5 },
    effects: setAiGhostSuggestion.of({ from: 5, text: " world!" })
  }).state;

  const afterSpaceW = withGhost.update({
    changes: { from: 5, insert: " w" },
    selection: { anchor: 7 }
  }).state;
  assert.deepEqual(afterSpaceW.field(aiGhostSuggestionField), {
    from: 7,
    text: "orld!"
  });

  // Typing the remainder clears the completed ghost cleanly
  const completed = afterSpaceW.update({
    changes: { from: 7, insert: "orld!" },
    selection: { anchor: 12 }
  }).state;
  assert.equal(completed.field(aiGhostSuggestionField), null);
});

test("selection change clears the active suggestion", () => {
  const withGhost = createState().update({
    effects: setAiGhostSuggestion.of({ from: 5, text: " completion" })
  }).state;

  const moved = withGhost.update({ selection: { anchor: 1 } }).state;
  assert.equal(moved.field(aiGhostSuggestionField), null);
});

test("unrelated transactions keep the suggestion", () => {
  const withGhost = createState().update({
    effects: setAiGhostSuggestion.of({ from: 5, text: " completion" })
  }).state;

  const untouched = withGhost.update({}).state;
  assert.deepEqual(untouched.field(aiGhostSuggestionField), { from: 5, text: " completion" });
});

test("null effect clears the suggestion explicitly", () => {
  const withGhost = createState().update({
    effects: setAiGhostSuggestion.of({ from: 5, text: " completion" })
  }).state;

  const cleared = withGhost.update({ effects: setAiGhostSuggestion.of(null) }).state;
  assert.equal(cleared.field(aiGhostSuggestionField), null);
});

test("AiInlineCompletionCache supports exact and forward-typing prefix-overlap hits with LRU bounds", () => {
  const cache = new AiInlineCompletionCache(3);
  cache.store("markdown", "intro\n", "显然这是", "", "二元正态分布");

  // Exact match
  assert.equal(cache.lookup("markdown", "intro\n", "显然这是", ""), "二元正态分布");
  // Forward-typing overlap match (0ms continuation after typing "二元")
  assert.equal(cache.lookup("markdown", "intro\n", "显然这是二元", ""), "正态分布");
  // Non-matching forward edit returns null
  assert.equal(cache.lookup("markdown", "intro\n", "显然这是多元", ""), null);

  // Bounded LRU eviction
  cache.store("latex", "", "x + ", "$", "y = 1");
  cache.store("latex", "", "a + ", "$", "b = 2");
  cache.store("latex", "", "c + ", "$", "d = 3");
  assert.equal(cache.size, 3);
  assert.equal(cache.lookup("markdown", "intro\n", "显然这是", ""), null);
  assert.equal(cache.lookup("latex", "", "x + y", "$"), " = 1");
});

test("shouldSuppressAutoInlineTrigger and computeAdaptiveInlineDebounceMs follow Copilot heuristics", () => {
  // Mid-word / mid-CJK / mid-command caret suppresses auto-trigger
  assert.equal(shouldSuppressAutoInlineTrigger("hel", "lo"), true);
  assert.equal(shouldSuppressAutoInlineTrigger("二元", "正态"), true);
  assert.equal(shouldSuppressAutoInlineTrigger("$", "\\alpha$"), true);

  // End-of-line or before closing delimiter allows trigger
  assert.equal(shouldSuppressAutoInlineTrigger("二元正态", ""), false);
  assert.equal(shouldSuppressAutoInlineTrigger("$x + ", "$"), false);
  assert.equal(shouldSuppressAutoInlineTrigger("f(x", ")"), false);

  // Adaptive cadence: fast after punctuation/space/math operators, full mid-word
  assert.equal(computeAdaptiveInlineDebounceMs(320, "显然，"), 112);
  assert.equal(computeAdaptiveInlineDebounceMs(320, "$x = "), 112);
  assert.equal(computeAdaptiveInlineDebounceMs(320, "theorem"), 320);
  assert.equal(computeAdaptiveInlineDebounceMs(60, "显然，"), 45);
  assert.equal(computeAdaptiveInlineDebounceMs(30, "显然，"), 30);
});

test("buildAiCompletionRequestInput quantizes prefix/suffix to 128-char blocks for KV cache hits and detects singleLine", () => {
  const headText = "A".repeat(700);
  const tailText = "\n" + "B".repeat(400);
  const doc1 = `${headText}定理一表明${tailText}`;
  const caret1 = headText.length + 5;
  const doc2 = `${headText}定理一表明该收敛${tailText}`;
  const caret2 = headText.length + 8;

  const req1 = buildAiCompletionRequestInput(doc1, caret1, 1, caret1 + 1);
  const req2 = buildAiCompletionRequestInput(doc2, caret2, 1, caret2 + 1);

  // Consecutive forward keystrokes share the exact same quantized prefix start (no 1-char left shift!)
  assert.equal(req2.prefix.startsWith(req1.prefix), true);
  assert.equal((doc1.indexOf(req1.prefix)) % KV_CACHE_BLOCK_CHARS, 0);
  assert.equal(req1.singleLine, true);

  // Multi-line contexts disable singleLine fast-stop
  assert.equal(detectSingleLineCompletionContext("   ", "", "markdown"), false);
  assert.equal(detectSingleLineCompletionContext("$$", "", "markdown"), false);
  assert.equal(detectSingleLineCompletionContext("\\begin{align*}", "", "latex"), false);
  assert.equal(detectSingleLineCompletionContext("\\begin{align*}", "\\end{align*}", "latex"), true);
});
