import puppeteer, { type Browser, type CDPSession, type Page } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  waitForResearchPlanAutoConfirm,
  type DeepResearchRunScope,
} from "../../src/browser/actions/deepResearch.js";
import type { BrowserLogger, ChromeClient } from "../../src/browser/types.js";
import { chromePath } from "./realChrome.js";

// The plan wait polls with delay() against Date.now(); a virtual clock moves both, so a 60s plan
// window and a 70s confirm window run in milliseconds while the page itself stays real.
const clock = vi.hoisted(() => ({
  now: 0,
  onDelay: null as null | ((now: number) => Promise<void>),
}));
vi.mock("../../src/browser/utils.js", async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  delay: async (ms: number) => {
    clock.now += ms;
    await clock.onDelay?.(clock.now);
  },
}));

const BASELINE = 2; // old user (0), old assistant (1), this run's user message (2)

const userUnit = (turn: string, text: string) =>
  `<div data-chatgpt-search-unit-key="${turn}:0:user"><div>${text}</div></div>`;
const assistantUnit = (turn: string, inner: string) =>
  `<div data-chatgpt-search-unit-key="${turn}:1:assistant"><div data-response-body="${turn}">${inner}</div></div>`;
const genericFrame = '<iframe src="about:blank" style="width:320px;height:300px"></iframe>';
const reportFrame = (name: string, body: string) =>
  `<iframe title="Deep research" name="${name}" srcdoc="<body>${body}</body>" style="width:600px;height:400px"></iframe>`;

describe.skipIf(!chromePath)("research plan wait in a real browser", () => {
  let browser: Browser;
  let page: Page;
  let session: CDPSession;
  let logs: string[];
  const logger = Object.assign((message: string) => logs.push(message), {
    verbose: false,
  }) as unknown as BrowserLogger;

  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath: chromePath, headless: true });
    page = await browser.newPage();
    session = await page.createCDPSession();
    await session.send("DOM.enable");
    await session.send("Page.enable");
    await session.send("Runtime.enable");
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  beforeEach(() => {
    logs = [];
    clock.now = 1_000_000;
    clock.onDelay = null;
    vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const show = async (oldAssistant: string, newAssistant: string | null) => {
    await page.setContent(
      `<html><body><main>${userUnit("t0", "earlier question")}${assistantUnit("t0", oldAssistant)}` +
        `${userUnit("t1", "this run's question")}` +
        `${newAssistant === null ? "" : assistantUnit("t1", newAssistant)}</main></body></html>`,
    );
  };
  // The same CDP surfaces production uses: page Runtime, frame tree, frame owner lookup.
  const runtime = {
    evaluate: (params: Record<string, unknown>) =>
      session.send("Runtime.evaluate", params as never),
  } as unknown as ChromeClient["Runtime"];
  const scope = (minTurnIndex: number | null): DeepResearchRunScope => ({
    minTurnIndex,
    Page: {
      getFrameTree: () => session.send("Page.getFrameTree"),
      createIsolatedWorld: (params: Record<string, unknown>) =>
        session.send("Page.createIsolatedWorld", params as never),
    } as unknown as ChromeClient["Page"],
    client: {
      send: (method: string, params?: Record<string, unknown>) =>
        session.send(method as never, params as never),
    } as unknown as ChromeClient,
  });
  const waitPlan = (minTurnIndex: number | null = BASELINE) =>
    waitForResearchPlanAutoConfirm(runtime, logger, scope(minTurnIndex));
  const said = (fragment: string) => logs.some((line) => line.includes(fragment));

  test("an earlier answer's plan wording and an old plain iframe never start a plan wait", async () => {
    await show(
      `Research plan: reading sources ${genericFrame}`,
      "A plain answer to this question.",
    );
    await waitPlan();
    expect(said("not detected within 60s")).toBe(true);
    expect(said("Research plan detected")).toBe(false);
    expect(said("execution started")).toBe(false);
  });

  test("a plan only in this run's answer is detected; without progress no start is logged", async () => {
    await show(
      "A plain earlier answer.",
      reportFrame("deep-research-plan", "Research plan<br>Start research"),
    );
    await waitPlan();
    expect(said("Research plan detected")).toBe(true);
    expect(said("execution started")).toBe(false);
    expect(said("Auto-confirm wait complete")).toBe(true);
  });

  test("progress in this run's frame starts the research; an older frame's progress does not", async () => {
    await show(
      reportFrame("deep-research-old", "Researching... reading sources"),
      reportFrame("deep-research-new", "Research plan"),
    );
    let polls = 0;
    clock.onDelay = async () => {
      polls += 1;
      if (polls !== 3) return;
      // The plan auto-confirms: this run's frame now shows progress.
      await page.evaluate(() => {
        const frame = document.querySelector<HTMLIFrameElement>('iframe[name="deep-research-new"]');
        if (frame?.contentDocument)
          frame.contentDocument.body.textContent = "Researching... reading sources";
      });
    };
    await waitPlan();
    expect(said("Research plan detected")).toBe(true);
    expect(said("execution started")).toBe(true);
    // Started only after the change, not from the older frame's progress at the first read.
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  test("a plain iframe in this run's answer is not a plan", async () => {
    await show("A plain earlier answer.", `A normal answer ${genericFrame}`);
    await waitPlan();
    expect(said("not detected within 60s")).toBe(true);
    expect(said("Research plan detected")).toBe(false);
  });

  test("progress that shows at the last confirm read still counts as a start", async () => {
    await show("A plain earlier answer.", reportFrame("deep-research-late", "Research plan"));
    const started = clock.now;
    clock.onDelay = async (now) => {
      // Phase B ends 70s after the plan was seen; progress shows on the read at that moment.
      if (now - started < 70_000) return;
      await page.evaluate(() => {
        const frame = document.querySelector<HTMLIFrameElement>(
          'iframe[name="deep-research-late"]',
        );
        if (frame?.contentDocument) frame.contentDocument.body.textContent = "Reading sources";
      });
    };
    await waitPlan();
    expect(said("execution started")).toBe(true);
    expect(said("Auto-confirm wait complete")).toBe(false);
  });

  test("progress text in this run's answer starts the research", async () => {
    await show("A plain earlier answer.", "Research plan ready. Researching... reading sources");
    await waitPlan();
    expect(said("Research plan detected")).toBe(true);
    expect(said("execution started")).toBe(true);
  });

  test("an unknown submitted turn claims nothing and hands over to completion monitoring", async () => {
    await show("Research plan: reading sources", reportFrame("deep-research", "Researching..."));
    await waitPlan(null);
    expect(said("submitted turn is unknown")).toBe(true);
    expect(said("Research plan detected")).toBe(false);
    expect(said("execution started")).toBe(false);
  });

  test("no answer yet for this run is not a plan", async () => {
    await show("Research plan: reading sources", null);
    await waitPlan();
    expect(said("not detected within 60s")).toBe(true);
  });
});
