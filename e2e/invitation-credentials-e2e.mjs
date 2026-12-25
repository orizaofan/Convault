// Run against Vite, like local-cache-e2e.mjs. No real credentials or invitations.
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    await page.route("**/api/**", route => route.fulfill({ status: 401, json: {} }));
    await page.goto(process.env.BASE_URL || "http://localhost:56123");
    const result = await page.evaluate(async () => {
      const { buildInvitation, containsCredential, containsOtherCredential } = await import("/src/agentPrompt.ts");
      await (await import("/src/i18n.ts")).loadLocale("en");
      const baseUrl = "https://example.invalid";
      const url = baseUrl + "/i/cvi_" + "a".repeat(24);
      const blocked = [];
      for (const lang of ["zh", "en"]) {
        const message = title => buildInvitation({ baseUrl, title, url, lang, uses: 1, files: true, joinUntil: "tomorrow", accessDays: 1 });
        const text = message("Review");
        if (!containsCredential(text) || containsOtherCredential(text, url)) return false;
        for (const title of [url, "cvt_" + "b".repeat(24), "cvi_" + "c".repeat(24), "Bearer example", "/dl/example"]) {
          blocked.push(containsOtherCredential(message(title), url));
        }
        for (const bad of [url + "?other", url + "#other", baseUrl + "/dl/" + url.split("/").pop(), url + "extra"]) {
          blocked.push(containsOtherCredential(text, bad));
        }
      }
      return blocked.every(Boolean);
    });
    assert.equal(result, true, engine.name());
  } finally {
    await browser.close();
  }
}
