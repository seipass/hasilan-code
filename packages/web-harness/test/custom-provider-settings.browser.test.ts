import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect, it } from "vitest";

it("adds a custom provider from settings and selects it in the catalog", async () => {
	const bundle = await build({
		stdin: {
			resolveDir: fileURLToPath(new URL("../", import.meta.url)),
			loader: "tsx",
			contents: `
import { createRoot } from "react-dom/client";
import { SettingsDialog } from "./src/client/SettingsDialog.tsx";
createRoot(document.getElementById("root")).render(<SettingsDialog onClose={() => {}} onSaved={() => {}} onHomeBackgroundChange={() => {}} />);`,
		},
		bundle: true,
		write: false,
		jsx: "automatic",
		loader: { ".css": "empty", ".module.css": "empty" },
		format: "iife",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	let saved: unknown;
	try {
		await page.route("http://fixture.test/**", async (route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/") await route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
			else if (path === "/api/models") await route.fulfill({ json: { providers: [], models: [], classifiers: [] } });
			else if (path === "/api/plugin-config/web-search")
				await route.fulfill({ json: { defaultProvider: "brave", configured: {}, rustxngUrl: "" } });
			else if (path === "/api/plugin-config/text-transform") await route.fulfill({ json: { language: "日本語" } });
			else if (path === "/api/plugin-config/workspace-router") await route.fulfill({ json: { configured: false } });
			else if (path === "/api/plugin-config/jev-computer") await route.fulfill({ json: {} });
			else if (path === "/api/plugin-config/team-tools")
				await route.fulfill({ json: { maxConcurrentAgents: 4, maxDepth: 3 } });
			else if (path === "/api/plugin-config/native-pi-runtime") await route.fulfill({ json: { tools: ["bash"] } });
			else if (path === "/api/environment-status") await route.fulfill({ json: {} });
			else if (path === "/api/providers") {
				saved = route.request().postDataJSON();
				await route.fulfill({
					json: {
						providers: [{ id: "local", name: "Local", configured: true, apiKey: true }],
						models: [],
						classifiers: [],
					},
				});
			} else await route.abort();
		});
		await page.goto("http://fixture.test/");
		await page.addScriptTag({ content: bundle.outputFiles[0].text });
		await page.getByRole("button", { name: "＋ プロバイダーを追加" }).click();
		await page.getByLabel("表示名").fill("Local");
		await page.getByLabel("プロバイダー ID").fill("local");
		await page.getByLabel("ベース URL").fill("http://localhost:11434/v1");
		await page.getByLabel("モデル ID（1 行に 1 件）").fill("first\nsecond");
		await page.getByLabel("画像入力に対応").check();
		await page.getByLabel("API キーなしで使用").check();
		await page.getByRole("button", { name: "追加", exact: true }).click();
		await expect
			.poll(() => saved)
			.toEqual({
				id: "local",
				name: "Local",
				baseUrl: "http://localhost:11434/v1",
				api: "openai-completions",
				models: ["first", "second"],
				contextWindow: 128000,
				maxTokens: 16384,
				reasoning: false,
				images: true,
				noKey: true,
			});
		await page.getByText("プロバイダーを追加しました。").waitFor();
		expect(await page.getByRole("button", { name: "Local", exact: false }).getAttribute("aria-pressed")).toBe("true");
	} finally {
		await page.close();
		await browser.close();
	}
}, 30000);
