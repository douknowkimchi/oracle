import { existsSync } from "node:fs";
import { expect, test } from "vitest";

// Browser-context expressions run inside ChatGPT, so they are checked against real DOM in a real
// browser. Set ORACLE_DOM_TEST_CHROME to a Chrome / chrome-headless-shell binary when none is
// installed at a standard location. CI must provide one: the suites fail there instead of skipping.
export const chromePath = [
  process.env.ORACLE_DOM_TEST_CHROME,
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));

test.runIf(process.env.CI === "true")("CI provides a browser for the DOM suites", () => {
  expect(chromePath, "set ORACLE_DOM_TEST_CHROME").toBeTruthy();
});
