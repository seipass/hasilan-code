import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect, it } from "vitest";

// Regression test for #6: prevent stale file mention completions while a new search is pending.
it("only completes file mentions from the current search", async () => {
	const bundle = await build({
		stdin: {
			resolveDir: fileURLToPath(new URL("../", import.meta.url)),
			loader: "tsx",
			contents: `
import { createRoot } from "react-dom/client";
import { ChatPane } from "./src/client/ChatPane.tsx";
const noop = () => {};
createRoot(document.getElementById("root")).render(
 <ChatPane connected workspaceId="fixture" draftKey="mention" modelControl={null} goalControl={null}
  gitSummaryManaged onDraftInserted={noop} onPendingInputAction={async () => {}}
  onFile={noop} onStop={noop} onParent={noop} onModelSelect={noop} onProviderSettings={noop}
  onSend={async text => { document.body.dataset.sent = text; return {}; }} />
);
`,
		},
		bundle: true,
		write: false,
		jsx: "automatic",
		loader: { ".css": "empty", ".module.css": "empty" },
		format: "iife",
		conditions: ["source"],
		define: { "process.env.NODE_ENV": '"production"' },
	});
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage({ reducedMotion: "reduce" });
		const nextResult = Promise.withResolvers<void>();
		await page.route("http://fixture.test/**", async (route) => {
			const url = new URL(route.request().url());
			if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
			if (!url.pathname.endsWith("/file-search")) return route.fulfill({ json: {} });
			const query = url.searchParams.get("q");
			if (query === "beta") await nextResult.promise;
			const name = query === "alpha" ? "alpha.txt" : "beta.txt";
			return route.fulfill({ json: [{ name, path: name, kind: "file" }] });
		});
		await page.goto("http://fixture.test/");
		await page.addScriptTag({ content: bundle.outputFiles[0].text });
		const input = page.getByRole("combobox", { name: "メッセージ" });
		await input.fill("@alpha");
		await page.getByRole("option", { name: "alpha.txt" }).waitFor();

		await input.fill("@beta");
		await input.press("Tab");
		expect(await input.inputValue()).toBe("@beta");
		expect(await input.getAttribute("aria-activedescendant")).toBeNull();
		await input.press("Enter");
		expect(await page.locator("body").getAttribute("data-sent")).toBeNull();

		nextResult.resolve();
		await page.getByRole("option", { name: "beta.txt" }).waitFor();
		await input.press("Enter");
		expect(await input.inputValue()).toBe("@beta.txt ");
		expect(await page.locator("body").getAttribute("data-sent")).toBeNull();
	} finally {
		await browser.close();
	}
}, 30000);
