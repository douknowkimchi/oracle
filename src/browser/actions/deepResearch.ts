import type { ChromeClient, BrowserLogger } from "../types.js";
import {
  DEEP_RESEARCH_PLUS_BUTTON,
  DEEP_RESEARCH_DROPDOWN_ITEM_TEXT,
  DEEP_RESEARCH_FRAME_TITLE,
  DEEP_RESEARCH_PILL_LABEL,
  DEEP_RESEARCH_POLL_INTERVAL_MS,
  DEEP_RESEARCH_AUTO_CONFIRM_WAIT_MS,
  DEEP_RESEARCH_DEFAULT_TIMEOUT_MS,
  FINISHED_ACTIONS_SELECTOR,
  STOP_BUTTON_SELECTOR,
} from "../constants.js";
import {
  buildConversationTurnListExpression,
  buildConversationTurnRoleFunction,
} from "../conversationTurns.js";
import { delay } from "../utils.js";
import { isDeepResearchIncompleteText } from "../deepResearchResult.js";
import { buildClickDispatcher } from "./domEvents.js";
import { buildComposerPickerHelpers, clickPoint } from "./composerPicker.js";
import { captureAssistantMarkdown, readAssistantSnapshot } from "./assistantResponse.js";
import { BrowserAutomationError } from "../../oracle/errors.js";

type ActivateOutcome =
  | { status: "activated" }
  | { status: "already-active" }
  | { status: "plus-button-missing" }
  | { status: "dropdown-item-missing"; available?: string[] }
  | { status: "pill-not-confirmed"; clickPoint?: { x?: number; y?: number } };

/**
 * Activates Deep Research before the prompt is typed. On the observed composer the
 * "Add files and more" list inserts an inline mention, confirmed by reading that mention; layouts
 * with the older composer plus menu keep the pill-confirmed path below.
 */
export async function activateDeepResearch(
  Runtime: ChromeClient["Runtime"],
  Input: ChromeClient["Input"],
  logger: BrowserLogger,
): Promise<void> {
  if ((await readDeepResearchComposerToken(Runtime)).present) {
    logger("Deep Research mode already active (composer mention)");
    return;
  }
  const addContext = await locateDeepResearchTarget(Runtime, "add-context");
  if (addContext.found) {
    await activateViaAddContext(Runtime, Input, logger, addContext);
    return;
  }
  const expression = buildActivateDeepResearchExpression();
  const outcome = await Runtime.evaluate({
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  const result = outcome.result?.value as ActivateOutcome | undefined;

  switch (result?.status) {
    case "activated":
      logger("Deep Research mode activated (composer plus menu)");
      return;
    case "already-active":
      logger("Deep Research mode already active (composer plus menu)");
      return;
    case "plus-button-missing":
      throw new BrowserAutomationError(
        "Could not find the composer plus button to activate Deep Research.",
        { stage: "deep-research-activate", code: "plus-button-missing" },
      );
    case "dropdown-item-missing": {
      const hint = result.available?.length
        ? ` Available options: ${result.available.join(", ")}`
        : "";
      throw new BrowserAutomationError(
        `"Deep research" option not found in composer dropdown.${hint} ` +
          "This feature may require a ChatGPT Plus or Pro subscription.",
        { stage: "deep-research-activate", code: "dropdown-item-missing" },
      );
    }
    case "pill-not-confirmed": {
      const point = result.clickPoint;
      if (typeof point?.x === "number" && typeof point.y === "number") {
        await clickTrustedPoint(Runtime, Input, point.x, point.y);
        if (await waitForDeepResearchPill(Runtime)) {
          logger("Deep Research mode activated (composer plus menu)");
          return;
        }
      }
      throw new BrowserAutomationError(
        "Deep Research pill did not appear after selection. The UI may have changed.",
        { stage: "deep-research-activate", code: "pill-not-confirmed" },
      );
    }
    default:
      throw new BrowserAutomationError("Unexpected result from Deep Research activation.", {
        stage: "deep-research-activate",
      });
  }
}

/** Observed "Add files and more" control and its Deep Research list item (not a role=menu). */
const ADD_CONTEXT_SELECTOR =
  'button[aria-label="Add files and more"][data-composer-navigation-target="add-context"]';
const DEEP_RESEARCH_LIST_ITEM_SELECTOR =
  'button[data-list-navigation-item="true"][data-plugin-impression-id="connector_openai_deep_research"]';
const DEEP_RESEARCH_TARGET_WAIT_MS = 5_000;

type DeepResearchTarget =
  | { found: false; diagnostic?: Record<string, unknown> }
  | { found: true; x: number; y: number; hit: boolean; open: boolean; count: number };

async function locateDeepResearchTarget(
  Runtime: ChromeClient["Runtime"],
  target: "add-context" | "list-item",
): Promise<DeepResearchTarget> {
  const { result } = await Runtime.evaluate({
    expression: `(() => {
      ${buildComposerPickerHelpers()}
      const composer = pickerComposerForm();
      const scope = ${JSON.stringify(target)} === "add-context" ? composer?.form : document;
      if (!scope) return { found: false, diagnostic: { composerFound: false } };
      const selector = ${JSON.stringify(target)} === "add-context"
        ? ${JSON.stringify(ADD_CONTEXT_SELECTOR)}
        : ${JSON.stringify(DEEP_RESEARCH_LIST_ITEM_SELECTOR)};
      const nodes = Array.from(scope.querySelectorAll(selector)).filter(pickerVisible);
      if (nodes.length !== 1) return { found: false, diagnostic: { count: nodes.length } };
      const point = pickerHit(nodes[0]);
      if (!point) return { found: false, diagnostic: { count: 1, rect: false } };
      return { found: true, ...point, open: pickerIsOpen(nodes[0]), count: 1 };
    })()`,
    returnByValue: true,
  });
  return (result?.value as DeepResearchTarget | undefined) ?? { found: false };
}

async function activateViaAddContext(
  Runtime: ChromeClient["Runtime"],
  Input: ChromeClient["Input"],
  logger: BrowserLogger,
  addContext: Extract<DeepResearchTarget, { found: true }>,
): Promise<void> {
  if (!addContext.open) {
    if (!addContext.hit) {
      throw new BrowserAutomationError(
        'The "Add files and more" control is covered; cannot open the Deep Research list.',
        { stage: "deep-research-activate", code: "plus-button-missing" },
      );
    }
    await clickPoint(Input, addContext);
  }
  const item = await waitForDeepResearchTarget(Runtime, "list-item");
  if (!item.found || !item.hit) {
    throw new BrowserAutomationError(
      '"Deep research" was not offered in the "Add files and more" list. This feature may require a ChatGPT Plus or Pro subscription.',
      { stage: "deep-research-activate", code: "dropdown-item-missing", diagnostic: item },
    );
  }
  await clickPoint(Input, item);
  const deadline = Date.now() + DEEP_RESEARCH_TARGET_WAIT_MS;
  let token = await readDeepResearchComposerToken(Runtime);
  while (!token.present && Date.now() < deadline) {
    await delay(200);
    token = await readDeepResearchComposerToken(Runtime);
  }
  if (!token.present) {
    logger(
      `[browser] Pre-submit Deep Research token diagnostic: ${JSON.stringify(token.occurrences)}`,
    );
    throw new BrowserAutomationError(
      "Deep Research mention did not appear in the composer after selection.",
      { stage: "deep-research-activate", code: "pill-not-confirmed" },
    );
  }
  logger("Deep Research mode activated (add-context list)");
}

async function waitForDeepResearchTarget(
  Runtime: ChromeClient["Runtime"],
  target: "add-context" | "list-item",
): Promise<DeepResearchTarget> {
  const deadline = Date.now() + DEEP_RESEARCH_TARGET_WAIT_MS;
  let located = await locateDeepResearchTarget(Runtime, target);
  while (!(located.found && located.hit) && Date.now() < deadline) {
    await delay(200);
    located = await locateDeepResearchTarget(Runtime, target);
  }
  return located;
}

/** Connector reference ChatGPT places in the composer once Deep Research is selected. */
const DEEP_RESEARCH_COMPOSER_TOKEN = "app://connector_openai_deep_research";

/**
 * Observed on the product profile: choosing Deep Research inserts an inline mention into the
 * ProseMirror editor, `span[contenteditable="false"]` whose `app-mention-path` and
 * `data-prompt-link-href` both equal the connector URI.
 */
const DEEP_RESEARCH_MENTION_ATTRIBUTES = ["app-mention-path", "data-prompt-link-href"] as const;

export interface DeepResearchTokenOccurrence {
  tag: string;
  role: string | null;
  /** Attribute names whose value contains the token (exact or not). */
  attributes: string[];
  textMatch: boolean;
  insideComposer: boolean;
  insideEditor: boolean;
  /** The node's own contenteditable value (null when it inherits). */
  contentEditable: string | null;
  /** Nearest contenteditable boundary at or above the node ("true"/"false"/null). */
  nearestEditableBoundary: string | null;
  accepted: boolean;
  reason: string;
}

export interface DeepResearchComposerTokenState {
  composerFound: boolean;
  /** True only when the prompt's editor holds an exact Deep Research mention node. */
  present: boolean;
  /** Collapsed length of the editor text outside non-editable mention nodes. */
  bodyTextLength: number;
  /** Every node holding the token string, accepted or not (bounded diagnostic). */
  occurrences: DeepResearchTokenOccurrence[];
}

/**
 * Reads whether the prompt's editor holds a Deep Research mention, then returns focus to that
 * editor. Accepted only: the node itself is `contenteditable="false"` inside the editor, and
 * `app-mention-path` or `data-prompt-link-href` equals the connector URI exactly. Prompt text,
 * typed links and attributes on editable nodes never count.
 */
export async function readDeepResearchComposerToken(
  Runtime: ChromeClient["Runtime"],
): Promise<DeepResearchComposerTokenState> {
  const { result } = await Runtime.evaluate({
    expression: buildDeepResearchComposerTokenExpression(),
    returnByValue: true,
  });
  const value = result?.value as DeepResearchComposerTokenState | undefined;
  return value ?? { composerFound: false, present: false, bodyTextLength: 0, occurrences: [] };
}

function buildDeepResearchComposerTokenExpression(): string {
  return `(() => {
    ${buildComposerPickerHelpers()}
    const TOKEN = ${JSON.stringify(DEEP_RESEARCH_COMPOSER_TOKEN)};
    const MENTION_ATTRIBUTES = ${JSON.stringify(DEEP_RESEARCH_MENTION_ATTRIBUTES)};
    const composer = pickerComposerForm();
    const editor = composer?.editor ?? null;
    const occurrences = [];
    let present = false;
    for (const node of document.querySelectorAll('*')) {
      const attributes = Array.from(node.attributes || [])
        .filter((attr) => String(attr.value || '').includes(TOKEN))
        .map((attr) => attr.name);
      const isLeaf = !node.children || node.children.length === 0;
      const textMatch = isLeaf && String(node.textContent || '').includes(TOKEN);
      if (attributes.length === 0 && !textMatch) continue;
      const insideComposer = Boolean(composer && composer.form.contains(node));
      const insideEditor = Boolean(editor && editor !== node && editor.contains(node));
      const boundary = node.closest?.('[contenteditable]') ?? null;
      const nearestEditableBoundary = boundary ? boundary.getAttribute('contenteditable') : null;
      const exactMention = MENTION_ATTRIBUTES.some((name) => node.getAttribute(name) === TOKEN);
      let reason = 'mention';
      if (!insideComposer) reason = 'outside-composer';
      else if (!insideEditor) reason = 'outside-editor';
      else if (!exactMention) reason = attributes.length === 0 ? 'text-only' : 'not-mention-attribute';
      else if (boundary !== node || nearestEditableBoundary !== 'false') reason = 'editable-node';
      else if (!pickerVisible(node)) reason = 'hidden';
      const accepted = reason === 'mention';
      present = present || accepted;
      if (occurrences.length < 12) {
        occurrences.push({
          tag: String(node.tagName || '').toLowerCase(),
          role: node.getAttribute?.('role') ?? null,
          attributes,
          textMatch,
          insideComposer,
          insideEditor,
          contentEditable: node.getAttribute?.('contenteditable') ?? null,
          nearestEditableBoundary,
          accepted,
          reason,
        });
      }
    }
    const bodyText = (node) => {
      if (node !== editor && node.getAttribute?.('contenteditable') === 'false') return '';
      let text = '';
      for (const child of node.childNodes || []) {
        text += child.nodeType === 3 ? (child.textContent || '') : bodyText(child);
      }
      return text;
    };
    const bodyTextLength = editor ? pickerText(bodyText(editor)).length : 0;
    try {
      editor?.focus?.({ preventScroll: true });
    } catch {}
    return { composerFound: Boolean(composer), present, bodyTextLength, occurrences };
  })()`;
}
async function clickTrustedPoint(
  Runtime: ChromeClient["Runtime"],
  Input: ChromeClient["Input"],
  x: number,
  y: number,
): Promise<void> {
  if (Input && typeof Input.dispatchMouseEvent === "function") {
    await Input.dispatchMouseEvent({ type: "mouseMoved", x, y });
    await Input.dispatchMouseEvent({ type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await Input.dispatchMouseEvent({ type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    return;
  }
  await Runtime.evaluate({
    expression: `(() => {
      const el = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
      if (!(el instanceof HTMLElement)) return false;
      el.click();
      return true;
    })()`,
    returnByValue: true,
  });
}

async function waitForDeepResearchPill(
  Runtime: ChromeClient["Runtime"],
  timeoutMs = 5000,
): Promise<boolean> {
  const { result } = await Runtime.evaluate({
    expression: buildWaitForDeepResearchPillExpression(timeoutMs),
    awaitPromise: true,
    returnByValue: true,
  });
  return Boolean(result?.value);
}

/**
 * Where the research of this run lives: conversation turns from the pre-send baseline on, and
 * Deep Research frames owned by those turns (or not in the pre-send target list). The plan wait
 * and the completion monitor read the same scope so both judge the same answer and frame.
 */
export interface DeepResearchRunScope {
  minTurnIndex?: number | null;
  Page?: ChromeClient["Page"];
  client?: ChromeClient;
  ignoredTargetKeys?: readonly string[];
  targetBaselineCaptured?: boolean;
  requireScopedTargetOwner?: boolean;
}

function toMinTurnLiteral(minTurnIndex: number | null | undefined): number {
  return typeof minTurnIndex === "number" && Number.isFinite(minTurnIndex) && minTurnIndex >= 0
    ? Math.floor(minTurnIndex)
    : -1;
}

/** Without a pre-send target list, a target counts only when its owner turn is new. */
function requiresScopedTargetOwner(minTurnLiteral: number, scope: DeepResearchRunScope): boolean {
  return (
    scope.requireScopedTargetOwner === true ||
    (minTurnLiteral >= 0 && scope.targetBaselineCaptured !== true)
  );
}

// Plan and progress wording read only inside this run's answer or Deep Research frame.
const RESEARCH_PLAN_PATTERN =
  /research plan|start research|stop research|determining steps for creating a report/i;
const RESEARCH_PROGRESS_PATTERN = /researching\.\.\.|reading sources|considering/i;

/** Browser-context `(iframe) => boolean`: the frame is a Deep Research report frame. */
function buildDeepResearchIframePredicate(): string {
  const title = JSON.stringify(DEEP_RESEARCH_FRAME_TITLE.toLowerCase());
  return `((frame) => {
    const descriptor = String(frame.getAttribute('src') || '') + ' ' + String(frame.getAttribute('name') || '');
    return /connector_openai_deep_research|deep-research/i.test(descriptor) ||
      String(frame.getAttribute('title') || '').trim().toLowerCase() === ${title};
  })`;
}

/**
 * Reads this run's assistant messages only (turns at or after the baseline). No baseline means
 * the run's answer cannot be told apart from older ones, so nothing is owned.
 */
function buildResearchPlanStateExpression(minTurnLiteral: number): string {
  return `(() => {
    const MIN_TURN_INDEX = ${minTurnLiteral};
    if (MIN_TURN_INDEX < 0) return { owned: false };
    const turnRole = ${buildConversationTurnRoleFunction()};
    const isResearchFrame = ${buildDeepResearchIframePredicate()};
    const turns = (${buildConversationTurnListExpression()})
      .slice(MIN_TURN_INDEX)
      .filter((turn) => turnRole(turn) === 'assistant');
    if (turns.length === 0) return { owned: false };
    const text = turns.map((turn) => turn.innerText || turn.textContent || '').join('\\n');
    return {
      owned: true,
      planText: new RegExp(${JSON.stringify(RESEARCH_PLAN_PATTERN.source)}, 'i').test(text),
      progressText: new RegExp(${JSON.stringify(RESEARCH_PROGRESS_PATTERN.source)}, 'i').test(text),
      researchFrame: turns.some((turn) => Array.from(turn.querySelectorAll('iframe')).some(isResearchFrame)),
    };
  })()`;
}

interface ResearchPlanState {
  planVisible: boolean;
  executionStarted: boolean;
}

async function readResearchPlanState(
  Runtime: ChromeClient["Runtime"],
  scope: DeepResearchRunScope,
  minTurnLiteral: number,
): Promise<ResearchPlanState> {
  const { result } = await Runtime.evaluate({
    expression: buildResearchPlanStateExpression(minTurnLiteral),
    returnByValue: true,
  });
  const turn = (result?.value ?? {}) as {
    owned?: boolean;
    planText?: boolean;
    progressText?: boolean;
    researchFrame?: boolean;
  };
  const frames = await readScopedResearchFrames(Runtime, scope, minTurnLiteral);
  const reads = [frames.target, frames.inPage].filter(
    (read): read is DeepResearchFrameStatus => read !== null,
  );
  const ownedTurn = turn.owned === true;
  return {
    planVisible:
      (ownedTurn && Boolean(turn.planText || turn.progressText || turn.researchFrame)) ||
      reads.some((read) => read.completed || read.inProgress || read.textLength > 0),
    executionStarted:
      (ownedTurn && turn.progressText === true) ||
      reads.some((read) => read.completed || read.executionStarted === true),
  };
}

/**
 * After prompt submission, waits for this run's research plan to appear and auto-confirm
 * (~60s countdown + 10s safety margin). A plan on screen is not a started research: the start
 * is logged only when this run's answer or frame shows progress. When the submitted turn is
 * unknown nothing is claimed and completion monitoring takes over.
 */
export async function waitForResearchPlanAutoConfirm(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
  scope: DeepResearchRunScope,
  autoConfirmWaitMs: number = DEEP_RESEARCH_AUTO_CONFIRM_WAIT_MS,
): Promise<void> {
  const minTurnLiteral = toMinTurnLiteral(scope.minTurnIndex);
  if (minTurnLiteral < 0) {
    logger(
      "Research plan check skipped: the submitted turn is unknown; monitoring completion instead",
    );
    return;
  }

  // Phase A: Detect this run's research plan (up to 60s)
  const planDeadline = Date.now() + 60_000;
  let state: ResearchPlanState | null = null;
  while (Date.now() < planDeadline) {
    const read = await readResearchPlanState(Runtime, scope, minTurnLiteral);
    if (read.planVisible) {
      state = read;
      break;
    }
    await delay(2_000);
  }

  if (!state) {
    logger(
      "Warning: Research plan not detected within 60s; continuing (may have auto-confirmed already)",
    );
    return;
  }
  logger("Research plan detected, waiting for auto-confirm countdown...");

  // Phase B: Wait for this run's research to show progress
  const confirmStart = Date.now();
  while (Date.now() - confirmStart < autoConfirmWaitMs) {
    if (state.executionStarted) {
      logger("Research plan confirmed, execution started");
      return;
    }
    await delay(5_000);
    state = await readResearchPlanState(Runtime, scope, minTurnLiteral);
  }
  if (state.executionStarted) {
    logger("Research plan confirmed, execution started");
    return;
  }

  logger("Auto-confirm wait complete, proceeding to monitor research progress");
}

/**
 * This run's Deep Research frames: the target-attach read (OOPIF) and, unless that already has
 * a completed report, the in-page frame read (legacy/inline rendering). Raw reads, unfiltered.
 */
async function readScopedResearchFrames(
  Runtime: ChromeClient["Runtime"],
  scope: DeepResearchRunScope,
  minTurnLiteral: number,
): Promise<{ target: DeepResearchFrameStatus | null; inPage: DeepResearchFrameStatus | null }> {
  const target = scope.client
    ? ((
        await readDeepResearchTargetResult(
          scope.client,
          new Set(scope.ignoredTargetKeys ?? []),
          requiresScopedTargetOwner(minTurnLiteral, scope) ? minTurnLiteral : -1,
        ).catch(() => null)
      )?.read ?? null)
    : null;
  // A completed target read is authoritative. If the target read is missing or only
  // in-progress, still try the in-page frame path so an incomplete target read does not
  // suppress a completed report there (legacy/inline rendering).
  const inPage =
    !filterIncompleteDeepResearchRead(target)?.completed && scope.Page
      ? ((
          await readDeepResearchFrameResult(
            Runtime,
            scope.Page,
            scope.client,
            minTurnLiteral,
          ).catch(() => null)
        )?.read ?? null)
      : null;
  return { target, inPage };
}

/**
 * Polls for Deep Research completion over 5-30+ minutes.
 * Returns the full response text, optional HTML, and turn metadata.
 */
export async function waitForDeepResearchCompletion(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
  timeoutMs: number = DEEP_RESEARCH_DEFAULT_TIMEOUT_MS,
  minTurnIndex?: number | null,
  Page?: ChromeClient["Page"],
  client?: ChromeClient,
  options?: {
    ignoredTargetKeys?: readonly string[];
    requireScopedTargetOwner?: boolean;
    targetBaselineCaptured?: boolean;
  },
): Promise<{
  text: string;
  html?: string;
  meta: { turnId?: string | null; messageId?: string | null };
}> {
  const start = Date.now();
  let lastLogTime = start;
  let lastTextLength = 0;
  const minTurnLiteral = toMinTurnLiteral(minTurnIndex);
  const scopedToNewTurns = minTurnLiteral >= 0;
  const scope: DeepResearchRunScope = { minTurnIndex, Page, client, ...options };
  let observedResearchEvidence = false;
  let loggedIncompleteResult = false;

  logger(`Monitoring Deep Research (timeout: ${Math.round(timeoutMs / 60_000)}min)...`);

  while (Date.now() - start < timeoutMs) {
    const { result } = await Runtime.evaluate({
      expression: buildDeepResearchCompletionPollExpression(minTurnLiteral),
      returnByValue: true,
    });

    const val = result?.value as
      | {
          finished?: boolean;
          stopVisible?: boolean;
          textLength?: number;
          hasIframe?: boolean;
          hasActiveScopedResearch?: boolean;
          incompleteResult?: boolean;
          researchActivity?: boolean;
          accountBlocked?: boolean;
        }
      | undefined;

    if (val?.accountBlocked) {
      throw new BrowserAutomationError(
        "ChatGPT account security block detected during Deep Research. Open chatgpt.com in Chrome, secure the account, then rerun Oracle.",
        { stage: "chatgpt-account-blocked", code: "chatgpt-account-blocked" },
      );
    }
    // ChatGPT renders the Deep Research report inside an out-of-process,
    // sandboxed iframe (connector_openai_deep_research.*.oaiusercontent.com),
    // doubly nested and same-origin. That OOPIF does NOT appear in the main
    // page's frame tree, so the in-page isolated-world path
    // (readDeepResearchFrameResult) can never see it. The target-attach path
    // (readDeepResearchTargetResult) attaches to the iframe's own CDP target and
    // walks its nested frames, so it CAN read the report. Prefer the target path
    // and fall back to the in-page frame path for legacy/inline rendering.
    const { target: rawTargetResult, inPage: rawInPageResult } = await readScopedResearchFrames(
      Runtime,
      scope,
      minTurnLiteral,
    );
    const targetResult = filterIncompleteDeepResearchRead(rawTargetResult);
    const inPageResult = filterIncompleteDeepResearchRead(rawInPageResult);
    const read = pickPreferredDeepResearchRead(targetResult, inPageResult);
    // Target keys captured before submission are ignored, so a target result is
    // tied to this run. Main-page iframes are not: old reports can remain in the
    // conversation and must never authorize a new normal-response fallback.
    observedResearchEvidence ||= Boolean(
      rawTargetResult ||
      (scopedToNewTurns && rawInPageResult) ||
      val?.researchActivity ||
      val?.hasActiveScopedResearch,
    );
    if (read?.completed && read.text) {
      logger(`Deep Research completed (${Math.round((Date.now() - start) / 1000)}s elapsed)`);
      return {
        text: read.text,
        html: read.html,
        meta: { turnId: null, messageId: null },
      };
    }

    // Completion detected
    if (val?.finished) {
      if (!observedResearchEvidence) {
        throw new BrowserAutomationError(
          "ChatGPT returned a completed response without starting Deep Research. The Deep Research selection may have silently fallen back to a normal response.",
          { stage: "deep-research-not-started", code: "deep-research-not-started" },
        );
      }
      logger(`Deep Research completed (${Math.round((Date.now() - start) / 1000)}s elapsed)`);
      return await extractDeepResearchResult(Runtime, logger, minTurnIndex ?? undefined);
    }

    const incompleteFrameResult = Boolean(
      (rawTargetResult?.completed && !targetResult?.completed) ||
      (rawInPageResult?.completed && !inPageResult?.completed),
    );
    if ((val?.incompleteResult || incompleteFrameResult) && !loggedIncompleteResult) {
      logger("Deep Research interim status detected; waiting for the final report");
      loggedIncompleteResult = true;
    }

    // Progress logging every 60 seconds
    const now = Date.now();
    if (now - lastLogTime >= 60_000) {
      const elapsed = Math.round((now - start) / 1000);
      const chars = Math.max(val?.textLength ?? 0, read?.textLength ?? 0);
      const phase =
        read?.inProgress || val?.hasIframe
          ? "researching"
          : val?.stopVisible
            ? "generating"
            : "waiting";
      logger(`Deep Research ${phase}... ${elapsed}s elapsed, ~${chars} chars`);
      lastLogTime = now;
    }

    lastTextLength = Math.max(val?.textLength ?? 0, read?.textLength ?? 0, lastTextLength);
    await delay(DEEP_RESEARCH_POLL_INTERVAL_MS);
  }

  // Timeout — throw with metadata for potential reattach
  const elapsed = Math.round((Date.now() - start) / 1000);
  throw new BrowserAutomationError(
    `Deep Research did not complete within ${Math.round(timeoutMs / 60_000)} minutes (${elapsed}s elapsed). ` +
      "Use 'oracle session <id>' to reattach later, or increase --timeout.",
    {
      stage: "deep-research-timeout",
      code: "deep-research-timeout",
      elapsedMs: Date.now() - start,
      lastTextLength,
    },
  );
}

/**
 * Extracts the Deep Research result using existing assistant response
 * extraction logic (readAssistantSnapshot + captureAssistantMarkdown).
 */
export async function extractDeepResearchResult(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
  minTurnIndex?: number,
): Promise<{
  text: string;
  html?: string;
  meta: { turnId?: string | null; messageId?: string | null };
}> {
  const snapshot = await readAssistantSnapshot(Runtime, minTurnIndex);
  const meta = {
    turnId: snapshot?.turnId ?? null,
    messageId: snapshot?.messageId ?? null,
  };

  // Try the copy-button approach first for clean markdown
  const markdown = await captureAssistantMarkdown(Runtime, meta, logger);
  if (markdown && !isDeepResearchIncompleteText(markdown)) {
    return { text: markdown, html: snapshot?.html ?? undefined, meta };
  }

  // Fall back to snapshot text
  if (snapshot?.text && !isDeepResearchIncompleteText(snapshot.text)) {
    return { text: snapshot.text, html: snapshot.html ?? undefined, meta };
  }

  throw new BrowserAutomationError(
    "Deep Research completed but failed to extract the response text.",
    { stage: "deep-research-extract", code: "extraction-failed" },
  );
}

export function isDeepResearchPlaceholderTextForTest(text: string): boolean {
  return isDeepResearchIncompleteText(text);
}

interface DeepResearchFrameTree {
  frame?: { id?: string; url?: string; name?: string };
  childFrames?: DeepResearchFrameTree[];
}

interface DeepResearchFrameStatus {
  completed: boolean;
  inProgress: boolean;
  /** The frame shows research progress (not only a plan). */
  executionStarted?: boolean;
  textLength: number;
  text?: string;
  html?: string;
}

interface DeepResearchTargetScanResult {
  read: DeepResearchFrameStatus | null;
  targetKeys: string[];
}

interface DeepResearchTargetSessionResult {
  confirmed: boolean;
  read: DeepResearchFrameStatus | null;
  frameId?: string;
}

interface DeepResearchFrameReadResult {
  read: DeepResearchFrameStatus;
  ownerTurnIndex: number | null;
}

function filterIncompleteDeepResearchRead(
  result: DeepResearchFrameStatus | null,
): DeepResearchFrameStatus | null {
  if (!result?.completed || !result.text || !isDeepResearchIncompleteText(result.text)) {
    return result;
  }
  return { ...result, completed: false, inProgress: true };
}

export function filterIncompleteDeepResearchReadForTest(
  result: DeepResearchFrameStatus | null,
): DeepResearchFrameStatus | null {
  return filterIncompleteDeepResearchRead(result);
}

/**
 * Choose the authoritative Deep Research read between the target-attach result
 * and the in-page frame result. A completed read wins (target preferred, since
 * it reads the live OOPIF directly); otherwise the best in-progress/text-bearing
 * read is kept so progress logging still advances. This preserves the legacy
 * Page-first inline behaviour: when the target read is missing or incomplete,
 * a completed in-page result is still returned.
 */
function pickPreferredDeepResearchRead(
  targetResult: DeepResearchFrameStatus | null,
  inPageResult: DeepResearchFrameStatus | null,
): DeepResearchFrameStatus | null {
  if (targetResult?.completed) {
    return targetResult;
  }
  if (inPageResult?.completed) {
    return inPageResult;
  }
  return targetResult ?? inPageResult;
}

export function pickPreferredDeepResearchReadForTest(
  targetResult: DeepResearchFrameStatus | null,
  inPageResult: DeepResearchFrameStatus | null,
): DeepResearchFrameStatus | null {
  return pickPreferredDeepResearchRead(targetResult, inPageResult);
}

async function readDeepResearchFrameResult(
  Runtime: ChromeClient["Runtime"],
  Page: ChromeClient["Page"],
  client?: ChromeClient,
  minTurnIndex = -1,
): Promise<DeepResearchFrameReadResult | null> {
  const pageWithFrames = Page as ChromeClient["Page"] & {
    getFrameTree?: () => Promise<{ frameTree?: DeepResearchFrameTree }>;
    createIsolatedWorld?: (params: {
      frameId: string;
      worldName?: string;
      grantUniveralAccess?: boolean;
    }) => Promise<{ executionContextId?: number }>;
  };
  if (
    typeof pageWithFrames.getFrameTree !== "function" ||
    typeof pageWithFrames.createIsolatedWorld !== "function"
  ) {
    return null;
  }
  const frameTree = (await pageWithFrames.getFrameTree())?.frameTree;
  const frameIds = collectPageDeepResearchFrameIds(frameTree);
  if (frameIds.length === 0) {
    return null;
  }
  const rawClient = client as
    | (ChromeClient & {
        send?: (
          method: string,
          params?: Record<string, unknown>,
          sessionId?: string,
        ) => Promise<unknown>;
        oraclePageSessionId?: string;
      })
    | undefined;
  if (minTurnIndex >= 0) {
    if (typeof rawClient?.send !== "function") {
      return null;
    }
  }
  let best: DeepResearchFrameReadResult | null = null;
  for (const frameId of frameIds) {
    let ownerTurnIndex: number | null = null;
    if (minTurnIndex >= 0 && rawClient?.send) {
      ownerTurnIndex = await readDeepResearchTargetOwnerTurnIndex(
        rawClient as ChromeClient & { send: NonNullable<typeof rawClient.send> },
        frameId,
        rawClient.oraclePageSessionId,
      );
      if (ownerTurnIndex === null || ownerTurnIndex < minTurnIndex) {
        continue;
      }
    }
    const world = await pageWithFrames.createIsolatedWorld({
      frameId,
      worldName: "oracle-deep-research",
      grantUniveralAccess: true,
    });
    if (typeof world.executionContextId !== "number") {
      continue;
    }
    const { result } = await Runtime.evaluate({
      expression: buildDeepResearchFrameStatusExpression(),
      contextId: world.executionContextId,
      returnByValue: true,
    });
    const read = (result?.value as DeepResearchFrameStatus | undefined) ?? null;
    if (!read) {
      continue;
    }
    best = { read, ownerTurnIndex };
    if (read.completed) {
      return best;
    }
  }
  return best;
}

async function readDeepResearchTargetResult(
  client: ChromeClient,
  ignoredTargetKeys: ReadonlySet<string> = new Set(),
  minTurnIndex = -1,
): Promise<DeepResearchTargetScanResult | null> {
  const rawClient = client as ChromeClient & {
    send?: (
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string,
    ) => Promise<unknown>;
    oraclePageSessionId?: string;
  };
  if (typeof rawClient.send !== "function") {
    return null;
  }
  if (typeof client.on !== "function") {
    return null;
  }

  // On the browser-WSEndpoint path, `client` is a session-bound wrapper whose
  // domain methods target the page session but whose raw `send` is the
  // browser-level send. We must therefore pass the page session id explicitly so
  // Target.setAutoAttach binds to THIS page (not the whole browser). For a direct
  // tab client this is undefined and `send` already defaults to the page session.
  const pageSessionId = rawClient.oraclePageSessionId;

  const sessions = new Map<string, { targetId?: string; url: string }>();
  const ownedSessionIds = new Set<string>();
  const onAttached = (params: unknown, parentSessionId?: string) => {
    // chrome-remote-interface emits flattened target events both on the
    // session-specific event name and on the shared base event. The second
    // callback argument identifies the parent page session; ignore events from
    // other tabs when this client wraps a shared browser WebSocket.
    if (pageSessionId && parentSessionId !== pageSessionId) {
      return;
    }
    const targetInfo = (
      params as { targetInfo?: { targetId?: string; url?: string; type?: string } } | undefined
    )?.targetInfo;
    const eventSessionId =
      (params as { sessionId?: string } | undefined)?.sessionId ?? parentSessionId;
    const url = targetInfo?.url ?? "";
    const type = targetInfo?.type ?? "";
    if (eventSessionId && isDeepResearchTarget(url, type)) {
      sessions.set(eventSessionId, { targetId: targetInfo?.targetId, url });
      ownedSessionIds.add(eventSessionId);
    }
  };

  client.on("Target.attachedToTarget", onAttached as never);
  try {
    // Scope discovery to the current Oracle-controlled page. `client` is
    // connected to the conversation page target, so enabling auto-attach on this
    // session only attaches THIS page's related targets (its Deep Research OOPIF
    // subframe) and emits Target.attachedToTarget for them.
    //
    // We deliberately do NOT enumerate Target.getTargets / attachToTarget here:
    // that scan is browser-wide, and in a shared/persistent Chrome profile it
    // would surface another tab's completed Deep Research report and let it be
    // saved into the current session (cross-tab leak). Only auto-attached,
    // page-scoped sessions are treated as belonging to this run.
    const autoAttachEnabled = await rawClient
      .send(
        "Target.setAutoAttach",
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
        pageSessionId,
      )
      .then(
        () => true,
        () => false,
      );
    if (!autoAttachEnabled) {
      return null;
    }
    await delay(100);

    // Owner lookups (title confirmation and turn scoping) resolve the iframe in this page.
    await rawClient.send("DOM.enable", {}, pageSessionId).catch(() => undefined);
    await rawClient.send("Runtime.enable", {}, pageSessionId).catch(() => undefined);

    // Baseline targets and owner turns before the submitted prompt are removed
    // first. Among remaining targets, a completed report is authoritative;
    // otherwise retain the newest meaningful progress read for status logging.
    let completed: DeepResearchFrameStatus | null = null;
    let latestProgress: DeepResearchFrameStatus | null = null;
    const targetKeys: string[] = [];
    for (const [sessionId, target] of sessions) {
      const sessionResult = await readDeepResearchTargetSession(
        rawClient,
        sessionId,
        target.url,
        pageSessionId,
      );
      if (!sessionResult.confirmed) {
        continue;
      }
      if (target.targetId) {
        targetKeys.push(target.targetId);
      }
      if (target.targetId && ignoredTargetKeys.has(target.targetId)) {
        continue;
      }
      if (minTurnIndex >= 0) {
        const ownerTurnIndex = sessionResult.frameId
          ? await readDeepResearchTargetOwnerTurnIndex(
              rawClient,
              sessionResult.frameId,
              pageSessionId,
            )
          : null;
        if (ownerTurnIndex === null || ownerTurnIndex < minTurnIndex) {
          continue;
        }
      }
      const value = sessionResult.read;
      if (value?.completed) {
        completed = value;
      } else if (value && (value.inProgress || value.textLength > 0)) {
        latestProgress = value;
      }
    }
    return {
      read: completed ?? latestProgress,
      targetKeys,
    };
  } finally {
    await rawClient
      .send(
        "Target.setAutoAttach",
        {
          autoAttach: false,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
        pageSessionId,
      )
      .catch(() => undefined);
    await Promise.all(
      Array.from(ownedSessionIds, (sessionId) =>
        rawClient.send("Target.detachFromTarget", { sessionId }).catch(() => undefined),
      ),
    );
    (
      client as ChromeClient & { removeListener?: (event: string, listener: unknown) => void }
    ).removeListener?.("Target.attachedToTarget", onAttached);
  }
}

export async function captureDeepResearchTargetKeys(client: ChromeClient): Promise<string[]> {
  const scan = await readDeepResearchTargetResult(client);
  if (!scan) {
    throw new Error("Deep Research target baseline capture unavailable");
  }
  return scan.targetKeys;
}

type RawCdpSender = {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
};

/** Runs `functionDeclaration` on the page's <iframe> element that owns `frameId`. */
async function callOnFrameOwner(
  rawClient: RawCdpSender,
  frameId: string,
  pageSessionId: string | undefined,
  functionDeclaration: string,
): Promise<unknown> {
  const owner = (await rawClient
    .send("DOM.getFrameOwner", { frameId }, pageSessionId)
    .catch(() => null)) as { backendNodeId?: number } | null;
  if (typeof owner?.backendNodeId !== "number") {
    return null;
  }
  const resolved = (await rawClient
    .send("DOM.resolveNode", { backendNodeId: owner.backendNodeId }, pageSessionId)
    .catch(() => null)) as { object?: { objectId?: string } } | null;
  const objectId = resolved?.object?.objectId;
  if (!objectId) {
    return null;
  }
  try {
    const response = (await rawClient
      .send(
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration, returnByValue: true },
        pageSessionId,
      )
      .catch(() => null)) as { result?: { value?: unknown } } | null;
    return response?.result?.value ?? null;
  } finally {
    await rawClient
      .send("Runtime.releaseObject", { objectId }, pageSessionId)
      .catch(() => undefined);
  }
}

async function readDeepResearchTargetOwnerTurnIndex(
  rawClient: RawCdpSender,
  frameId: string,
  pageSessionId?: string,
): Promise<number | null> {
  const value = await callOnFrameOwner(
    rawClient,
    frameId,
    pageSessionId,
    `function() {
      const turns = ${buildConversationTurnListExpression()};
      const index = turns.findIndex((turn) => turn === this || turn.contains?.(this));
      return index >= 0 ? index : null;
    }`,
  );
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

/** A generic sandbox target is Deep Research only when its owner iframe says so. */
async function isDeepResearchOwnerFrame(
  rawClient: RawCdpSender,
  frameId: string | undefined,
  pageSessionId?: string,
): Promise<boolean> {
  if (!frameId) {
    return false;
  }
  const title = await callOnFrameOwner(
    rawClient,
    frameId,
    pageSessionId,
    "function() { return this.getAttribute('title'); }",
  );
  return isDeepResearchFrameTitle(title);
}

function isDeepResearchFrameTitle(title: unknown): boolean {
  return (
    typeof title === "string" &&
    title.trim().toLowerCase() === DEEP_RESEARCH_FRAME_TITLE.toLowerCase()
  );
}

async function readDeepResearchTargetSession(
  rawClient: RawCdpSender,
  sessionId: string,
  targetUrl: string,
  pageSessionId?: string,
): Promise<DeepResearchTargetSessionResult> {
  await rawClient.send("Runtime.enable", {}, sessionId).catch(() => undefined);
  await rawClient.send("Page.enable", {}, sessionId).catch(() => undefined);

  const frameTree = (await rawClient
    .send("Page.getFrameTree", {}, sessionId)
    .catch(() => null)) as { frameTree?: DeepResearchFrameTree } | null;
  const ownerFrameId = frameTree?.frameTree?.frame?.id;
  const confirmed =
    isConfirmedDeepResearchTarget(targetUrl, frameTree?.frameTree) ||
    (await isDeepResearchOwnerFrame(rawClient, ownerFrameId, pageSessionId));
  if (!confirmed) {
    return { confirmed: false, read: null };
  }
  const frameIds = collectDeepResearchFrameIds(frameTree?.frameTree);
  let best: DeepResearchFrameStatus | null = null;

  for (const frameId of frameIds) {
    const world = (await rawClient
      .send(
        "Page.createIsolatedWorld",
        {
          frameId,
          worldName: "oracle-deep-research",
          grantUniveralAccess: true,
        },
        sessionId,
      )
      .catch(() => null)) as { executionContextId?: number } | null;
    if (typeof world?.executionContextId !== "number") {
      continue;
    }
    const value = await evaluateDeepResearchFrameStatus(
      rawClient,
      sessionId,
      world.executionContextId,
    );
    if (value?.completed) {
      return { confirmed: true, read: value, frameId: ownerFrameId };
    }
    if ((value?.textLength ?? 0) > (best?.textLength ?? 0) || value?.inProgress) {
      best = value;
    }
  }

  const topFrameValue = await evaluateDeepResearchFrameStatus(rawClient, sessionId);
  if (topFrameValue?.completed) {
    return { confirmed: true, read: topFrameValue, frameId: ownerFrameId };
  }
  if ((topFrameValue?.textLength ?? 0) > (best?.textLength ?? 0) || topFrameValue?.inProgress) {
    best = topFrameValue;
  }

  return { confirmed: true, read: best, frameId: ownerFrameId };
}

async function evaluateDeepResearchFrameStatus(
  rawClient: {
    send: (
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string,
    ) => Promise<unknown>;
  },
  sessionId: string,
  contextId?: number,
): Promise<DeepResearchFrameStatus | null> {
  const response = (await rawClient
    .send(
      "Runtime.evaluate",
      {
        expression: buildDeepResearchFrameStatusExpression(),
        returnByValue: true,
        ...(typeof contextId === "number" ? { contextId } : {}),
      },
      sessionId,
    )
    .catch(() => null)) as { result?: { value?: DeepResearchFrameStatus } } | null;
  return response?.result?.value ?? null;
}

function isDeepResearchTarget(url: string, type: string): boolean {
  return type.toLowerCase() === "iframe" || isDeepResearchFrameDescriptor(url);
}

function isConfirmedDeepResearchTarget(
  targetUrl: string,
  tree: DeepResearchFrameTree | undefined,
): boolean {
  return isDeepResearchFrameDescriptor(targetUrl) || Boolean(findDeepResearchFrameId(tree));
}

function isDeepResearchFrameDescriptor(url: string, name = ""): boolean {
  const descriptor = `${url}\n${name}`.toLowerCase();
  return (
    descriptor.includes("connector_openai_deep_research") || descriptor.includes("deep-research")
  );
}

function findDeepResearchFrameId(tree: DeepResearchFrameTree | undefined): string | null {
  return collectPageDeepResearchFrameIds(tree)[0] ?? null;
}

function collectPageDeepResearchFrameIds(tree: DeepResearchFrameTree | undefined): string[] {
  if (!tree?.frame) {
    return [];
  }
  const ids: string[] = [];
  if (tree.frame.id && isDeepResearchFrameDescriptor(tree.frame.url ?? "", tree.frame.name ?? "")) {
    ids.push(tree.frame.id);
  }
  for (const child of tree.childFrames ?? []) {
    ids.push(...collectPageDeepResearchFrameIds(child));
  }
  return ids;
}

function collectDeepResearchFrameIds(tree: DeepResearchFrameTree | undefined): string[] {
  if (!tree?.frame) {
    return [];
  }
  const ids: string[] = [];
  const url = tree.frame.url ?? "";
  const name = tree.frame.name ?? "";
  if (
    url.includes("connector_openai_deep_research") ||
    url.includes("deep-research") ||
    name.includes("deep-research") ||
    name === "root"
  ) {
    if (tree.frame.id) {
      ids.push(tree.frame.id);
    }
  }
  for (const child of tree.childFrames ?? []) {
    ids.push(...collectDeepResearchFrameIds(child));
  }
  return ids;
}

function buildDeepResearchFrameStatusExpression(): string {
  return `(() => {
    const rawText = document.body?.innerText || '';
    const html = document.body?.innerHTML || '';
    const isPlaceholder = (line) => /^(called tool|used tool|użyto narzędzia|narzędzie wywołane)$/i.test(line);
    const isCompletionLine = (line) =>
      /^(research completed|badanie ukończone)\\b/i.test(line);
    const isCounterLine = (line) =>
      /^(\\d+\\s+)?(citation|citations|source|sources|search|searches|cytat|cytaty|cytatów|źródło|źródła|wyszukiwanie|wyszukiwania|wyszukiwań)\\b/i.test(line);
    const normalizeReport = (text) => {
      const lines = String(text || '')
        .split(/\\n+/)
        .map((line) => line.trim())
        .filter(Boolean)
        .filter((line) => !/^\\d+$/.test(line));
      const reportIndex = lines.findIndex((line) => /deep research report/i.test(line));
      const candidates = reportIndex >= 0 ? lines.slice(reportIndex + 1) : lines;
      let started = false;
      const reportLines = candidates.filter((line) => {
        if (!started) {
          if (
            /deep research report/i.test(line) ||
            isCompletionLine(line) ||
            isCounterLine(line) ||
            isPlaceholder(line)
          ) {
            return false;
          }
          started = true;
        }
        return true;
      });
      if (reportLines.length > 1 && reportLines[0] === reportLines[1]) {
        reportLines.shift();
      }
      return reportLines.join('\\n').trim();
    };
    const reportText = normalizeReport(rawText);
    const completed = /research completed|badanie ukończone/i.test(rawText) &&
      reportText.length >= 40 &&
      !isPlaceholder(reportText);
    const inProgress = /researching|badanie|searching|searches|wyszukiwa|citation|cytat|source|źród|reading|completed|ukończone/i.test(rawText);
    const executionStarted = new RegExp(${JSON.stringify(RESEARCH_PROGRESS_PATTERN.source)}, 'i').test(rawText);
    return {
      completed,
      inProgress,
      executionStarted,
      textLength: reportText.length || rawText.trim().length,
      text: completed ? reportText : undefined,
      html: completed ? html : undefined,
    };
  })()`;
}

export function findDeepResearchFrameIdForTest(
  tree: DeepResearchFrameTree | undefined,
): string | null {
  return findDeepResearchFrameId(tree);
}

export function isConfirmedDeepResearchTargetForTest(
  targetUrl: string,
  tree: DeepResearchFrameTree | undefined,
): boolean {
  return isConfirmedDeepResearchTarget(targetUrl, tree);
}

export function buildDeepResearchFrameStatusExpressionForTest(): string {
  return buildDeepResearchFrameStatusExpression();
}

/**
 * Quick status check for Deep Research — used during reattach to determine
 * whether research has completed, is still in progress, or is in an unknown state.
 */
export async function checkDeepResearchStatus(
  Runtime: ChromeClient["Runtime"],
  _logger: BrowserLogger,
): Promise<{
  completed: boolean;
  inProgress: boolean;
  hasIframe: boolean;
  textLength: number;
  placeholderOnly: boolean;
}> {
  const { result } = await Runtime.evaluate({
    expression: buildDeepResearchStatusExpression(),
    returnByValue: true,
  });

  const val = result?.value as
    | {
        completed?: boolean;
        inProgress?: boolean;
        hasIframe?: boolean;
        textLength?: number;
        placeholderOnly?: boolean;
      }
    | undefined;

  return {
    completed: val?.completed ?? false,
    inProgress: val?.inProgress ?? false,
    hasIframe: val?.hasIframe ?? false,
    textLength: val?.textLength ?? 0,
    placeholderOnly: val?.placeholderOnly ?? false,
  };
}

// ---------------------------------------------------------------------------
// DOM expression builder
// ---------------------------------------------------------------------------

function buildDeepResearchStatusExpression(): string {
  const finishedSelector = JSON.stringify(FINISHED_ACTIONS_SELECTOR);
  const stopSelector = JSON.stringify(STOP_BUTTON_SELECTOR);

  return `(() => {
    const stopVisible = Boolean(document.querySelector(${stopSelector}));
    const iframes = Array.from(document.querySelectorAll('iframe')).filter(f => {
      const rect = f.getBoundingClientRect();
      return rect.width > 200 && rect.height > 200;
    });
    const turnRole = ${buildConversationTurnRoleFunction()};
    const turns = (${buildConversationTurnListExpression()}).filter((turn) => turnRole(turn) === 'assistant');
    const lastTurn = turns[turns.length - 1];
    const finished = Boolean(lastTurn?.querySelector?.(${finishedSelector}));
    const text = (lastTurn?.textContent || '').trim();
    const normalized = text.toLowerCase().replace(/\\s+/g, ' ').trim();
    const placeholderOnly = /^(called tool|used tool|użyto narzędzia|narzędzie wywołane)$/.test(normalized);
    const textLength = text.length;
    return {
      completed: finished && !placeholderOnly && textLength >= 40,
      inProgress: stopVisible || iframes.length > 0,
      hasIframe: iframes.length > 0,
      textLength,
      placeholderOnly,
    };
  })()`;
}

function buildDeepResearchCompletionPollExpression(minTurnIndex: number): string {
  const finishedSelector = JSON.stringify(FINISHED_ACTIONS_SELECTOR);
  const stopSelector = JSON.stringify(STOP_BUTTON_SELECTOR);
  return `(() => {
    const MIN_TURN_INDEX = ${minTurnIndex};
    const stopVisible = Boolean(document.querySelector(${stopSelector}));
    const scopedToNewTurns = MIN_TURN_INDEX >= 0;
    const pageText = String(document.body?.innerText || '').toLowerCase().replace(/\\s+/g, ' ');
    const accountBlocked = pageText.includes('suspicious activity detected') &&
      pageText.includes('secure your account') &&
      pageText.includes('regain access');
    const turnRole = ${buildConversationTurnRoleFunction()};
    const isAssistantTurn = (node) =>
      turnRole(node) === 'assistant' ||
      String(node.getAttribute('data-testid') || '').toLowerCase().includes('conversation-turn') &&
        /chatgpt\\s+said/i.test(node.innerText || node.textContent || '');
    const conversationTurns = ${buildConversationTurnListExpression()};
    const allAssistantTurns = conversationTurns.filter(isAssistantTurn);
    const scopedTurns = scopedToNewTurns
      ? conversationTurns.slice(MIN_TURN_INDEX).filter(isAssistantTurn)
      : allAssistantTurns;
    const lastTurn = scopedTurns[scopedTurns.length - 1] || (scopedToNewTurns ? null : allAssistantTurns[allAssistantTurns.length - 1]);
    const text = (lastTurn?.textContent || '').trim();
    const normalized = text.toLowerCase().replace(/\\s+/g, ' ').trim();
    const textLength = text.length;
    const lines = text.split(/\\n+/).map(line => line.trim()).filter(Boolean);
    const tailIsPlanningPanel = text.length <= 1500 &&
      lines.length >= 4 &&
      lines.length <= 20 &&
      /^update$/i.test(lines[1] || '') &&
      /^stop research$/i.test(lines[lines.length - 1] || '') &&
      /^determining steps for creating a report(?:\\.\\.\\.)?$/i.test(lines[lines.length - 2] || '');
    const isToolStub = normalized === 'called tool' ||
      normalized === 'used tool' ||
      normalized === 'użyto narzędzia' ||
      normalized === 'narzędzie wywołane';
    const incompleteResult = isToolStub ||
      normalized === 'planning' ||
      normalized === 'researching' ||
      normalized === 'searching the web' ||
      (text.trimStart().startsWith('<system-reminder>') &&
        /<system-reminder>[\\s\\S]*#\\s*plan mode\\b/i.test(text)) ||
      tailIsPlanningPanel;
    const finished = Boolean(lastTurn?.querySelector(${finishedSelector})) &&
      textLength >= 40 &&
      !incompleteResult;
    const hasIframe = Array.from(document.querySelectorAll('iframe')).some(f => {
      const rect = f.getBoundingClientRect();
      return rect.width > 200 && rect.height > 200;
    });
    const isResearchFrame = ${buildDeepResearchIframePredicate()};
    const hasScopedDeepResearchIframe = Array.from(lastTurn?.querySelectorAll?.('iframe') || []).some(f => {
      const rect = f.getBoundingClientRect();
      return rect.width > 200 && rect.height > 200 && isResearchFrame(f);
    });
    const hasActiveScopedResearch = scopedToNewTurns && Boolean(lastTurn) &&
      hasScopedDeepResearchIframe &&
      (textLength < 40 || isToolStub || tailIsPlanningPanel || /chatgpt\\s+said:?$/i.test(text));
    return { finished, stopVisible, textLength, hasIframe, isToolStub, incompleteResult, researchActivity: tailIsPlanningPanel || (isToolStub && hasScopedDeepResearchIframe), hasActiveScopedResearch, accountBlocked };
  })()`;
}

export function buildDeepResearchStatusExpressionForTest(): string {
  return buildDeepResearchStatusExpression();
}

export function buildDeepResearchCompletionPollExpressionForTest(minTurnIndex = -1): string {
  return buildDeepResearchCompletionPollExpression(minTurnIndex);
}

function buildFindDeepResearchPillExpression(functionName = "findDeepResearchPill"): string {
  const pillLabel = JSON.stringify(DEEP_RESEARCH_PILL_LABEL);
  return `const ${functionName} = () => {
      const label = ${pillLabel}.toLowerCase();
      const selectors = [
        '.__composer-pill-composite',
        '.__composer-pill',
        '[class*="composer-pill"]',
      ].join(',');
      const candidates = Array.from(document.querySelectorAll(selectors));
      const composerRoots = Array.from(document.querySelectorAll('[data-testid="composer"], form, [class*="composer"]'));
      for (const root of composerRoots) {
        candidates.push(...Array.from(root.querySelectorAll('button, [role="button"], [class*="pill"], [class*="composer-pill"]')));
      }
      const seen = new Set();
      for (const pill of candidates) {
        if (!(pill instanceof Element) || seen.has(pill)) continue;
        seen.add(pill);
        const rect = pill.getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        const text = (pill.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const aria = (
          pill.getAttribute('aria-label') ||
          pill.querySelector('button')?.getAttribute('aria-label') ||
          ''
        ).toLowerCase();
        if (text.includes(label) || aria.includes(label)) {
          return pill;
        }
      }
      return null;
    };`;
}

function buildWaitForDeepResearchPillExpression(timeoutMs: number): string {
  return `(async () => {
    ${buildFindDeepResearchPillExpression()}
    const deadline = Date.now() + ${JSON.stringify(Math.max(timeoutMs, 0))};
    while (Date.now() < deadline) {
      if (findDeepResearchPill()) return true;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return Boolean(findDeepResearchPill());
  })()`;
}

function buildActivateDeepResearchExpression(): string {
  const plusBtnSelector = JSON.stringify(DEEP_RESEARCH_PLUS_BUTTON);
  const targetText = JSON.stringify(DEEP_RESEARCH_DROPDOWN_ITEM_TEXT);

  return `(async () => {
    ${buildClickDispatcher()}
    ${buildFindDeepResearchPillExpression()}

    const waitForPill = () => new Promise((resolve) => {
      let elapsed = 0;
      const tick = () => {
        if (findDeepResearchPill()) {
          resolve(true); return;
        }
        elapsed += 200;
        if (elapsed > 5000) { resolve(false); return; }
        setTimeout(tick, 200);
      };
      setTimeout(tick, 200);
    });

    const menuItemSelector = [
      '[data-radix-collection-item]',
      '[role="option"]',
      '[cmdk-item]',
      'button',
      '[role="menuitem"]',
      '[role="menuitemradio"]',
      '.__menu-item',
      '[class*="__menu-item"]',
      '[class*="menu-item"]',
    ].join(',');
    const dropdownItemSelector = [
      '[data-radix-collection-item]',
      '[role="menuitem"]',
      '[role="menuitemradio"]',
      '[role="option"]',
      '[cmdk-item]',
      'button',
      '.__menu-item',
      '[class*="__menu-item"]',
      '[class*="menu-item"]',
    ].join(',');
    const popoverSelector = [
      '.popover',
      '[class*="popover"]',
      '[data-radix-popper-content-wrapper]',
      '[data-floating-ui-portal]',
    ].join(',');
    const target = ${targetText}.toLowerCase();
    const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const getText = (item) => normalizeText(item.textContent || item.getAttribute?.('aria-label') || '');
    const isInPopover = (item) => Boolean(item.closest?.(popoverSelector));
    const isVisible = (item) => {
      const rect = item.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle?.(item);
      return !style || (style.visibility !== 'hidden' && style.display !== 'none');
    };
    const findPopoverSearchInput = () => Array.from(
      document.querySelectorAll('input, textarea, [contenteditable="true"]')
    ).find(item => {
      const type = (item.getAttribute?.('type') || '').toLowerCase();
      const testId = (item.getAttribute?.('data-testid') || '').toLowerCase();
      return isInPopover(item) &&
        isVisible(item) &&
        type !== 'file' &&
        testId !== 'upload-photos-input';
    }) || null;
    const setSearchText = (input, text) => {
      input.focus?.();
      if ('value' in input) input.value = text;
      else input.textContent = text;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const isDeepResearchText = (text) => (
      text === target ||
      text.startsWith(target + ' ') ||
      text === 'get a detailed report' ||
      text.startsWith('get a detailed report ') ||
      (text.includes(target) && text.includes('detailed report')) ||
      text.replace(/\\s+/g, '').startsWith('deepresearch')
    );
    const getClickableItem = (item) => item.closest?.(
      '[data-radix-collection-item], [role="option"], [cmdk-item], button, [role="menuitem"], [role="menuitemradio"], .__menu-item, [class*="__menu-item"], [class*="menu-item"]'
    ) || item;
    const findDeepResearchItem = (options = {}) => {
      const matches = Array.from(document.querySelectorAll(menuItemSelector))
        .filter(item => {
          const text = getText(item);
          return text &&
            text.length <= 180 &&
            isVisible(item) &&
            (!options.requirePopover || isInPopover(item)) &&
            isDeepResearchText(text);
        })
        .map(item => {
          const text = getText(item);
          const clickable = getClickableItem(item);
          const exact = text === target ? 0 : 1;
          const menuRow = /(^|\\s)__menu-item(\\s|$)/.test(clickable.className || '') ? 0 : 1;
          return { item: clickable, score: exact + menuRow, textLength: text.length };
        })
        .sort((a, b) => a.score - b.score || a.textLength - b.textLength);
      return matches[0]?.item || null;
    };
    const collectAvailableItems = (options = {}) => {
      const seen = new Set();
      return Array.from(document.querySelectorAll(dropdownItemSelector))
        .filter(item => !options.requirePopover || isInPopover(item))
        .filter(item => isVisible(item))
        .map(item => (item.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter(text => text && text.length <= 180)
        .filter(text => {
          const key = text.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    };

    // Step 0: Check if already active
    if (findDeepResearchPill()) {
      return { status: 'already-active' };
    }

    // Step 1: Open the composer tools menu. Avoid slash commands because they
    // mutate the main composer and can be submitted as normal prompt text.
    const plusBtn = document.querySelector(${plusBtnSelector}) ||
      Array.from(document.querySelectorAll('button')).find(
        b => (b.getAttribute('aria-label') || '').toLowerCase().includes('add files')
      );
    if (!plusBtn) return { status: 'plus-button-missing' };
    dispatchClickSequence(plusBtn);

    // Step 2: Wait for dropdown
    const waitForDropdown = () => new Promise((resolve) => {
      let elapsed = 0;
      const tick = () => {
        const items = collectAvailableItems({ requirePopover: true });
        if (findDeepResearchItem({ requirePopover: true }) || items.some(text => {
          const normalized = normalizeText(text);
          return normalized.includes('add photos') ||
            normalized.includes('create image') ||
            normalized.includes('web search') ||
            normalized.includes('deep research') ||
            normalized.includes('get a detailed report');
        })) { resolve(items); return; }
        elapsed += 150;
        if (elapsed > 3000) { resolve(items.length ? items : null); return; }
        setTimeout(tick, 150);
      };
      setTimeout(tick, 150);
    });
    const items = await waitForDropdown();
    if (!items) return { status: 'dropdown-item-missing', available: [] };

    // Step 3: Find "Deep research" item. Some ChatGPT variants only reveal it
    // after typing in the tools menu search field.
    let match = findDeepResearchItem({ requirePopover: true });
    let available = Array.isArray(items) ? items : collectAvailableItems({ requirePopover: true });
    if (!match) {
      const searchInput = findPopoverSearchInput();
      if (searchInput) {
        setSearchText(searchInput, ${targetText});
        await new Promise(resolve => setTimeout(resolve, 600));
        match = findDeepResearchItem({ requirePopover: true });
        available = collectAvailableItems({ requirePopover: true });
      }
    }
    if (!match) return { status: 'dropdown-item-missing', available };

    // Step 4: Click it
    match.scrollIntoView?.({ block: 'center', inline: 'center' });
    await new Promise(resolve => setTimeout(resolve, 100));
    const rect = match.getBoundingClientRect();
    const clickPoint = rect && rect.width > 0 && rect.height > 0
      ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      : undefined;
    dispatchClickSequence(match);

    // Step 5: Verify pill appeared
    const pillConfirmed = await waitForPill();
    return pillConfirmed ? { status: 'activated' } : { status: 'pill-not-confirmed', clickPoint };
  })()`;
}

export function buildActivateDeepResearchExpressionForTest(): string {
  return buildActivateDeepResearchExpression();
}
