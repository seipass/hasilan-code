import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect, it } from "vitest";

it("updates the saved standard palette while preserving custom colors", async () => {
	const bundle = await build({
		stdin: {
			resolveDir: fileURLToPath(new URL("../", import.meta.url)),
			loader: "tsx",
			contents: `
import { createRoot } from "react-dom/client";
import { ApplicationTheme } from "./src/client/ThemeAppearance.tsx";
import { preferences } from "./src/client/preferences.ts";
window.setAppearance = value => preferences.setItem("pi-web-appearance", JSON.stringify(value));
createRoot(document.getElementById("root")).render(<ApplicationTheme />);`,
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
	try {
		await page.route("http://fixture.test/**", async (route) => {
			if (new URL(route.request().url()).pathname === "/")
				await route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
			else await route.fulfill({ json: {} });
		});
		await page.goto("http://fixture.test/");
		await page.addScriptTag({ content: bundle.outputFiles[0].text });
		const appearance = {
			mode: "dark",
			dark: { background: "#111111", foreground: "#e2e2e2", accent: "#e2e2e2", contrast: 50 },
			light: { background: "#f5f5f5", foreground: "#1a1a1a", accent: "#1a1a1a", contrast: 50 },
			codeTheme: "auto",
			contentFont: "",
			codeFont: "",
			uiSize: 13,
			codeSize: 13,
			translucentSidebar: false,
		};
		const setAppearance = (value: typeof appearance) =>
			page.evaluate((next) => {
				(window as unknown as { setAppearance: (appearance: typeof next) => void }).setAppearance(next);
			}, value);
		const color = (name: string) =>
			page.evaluate((variable) => document.documentElement.style.getPropertyValue(variable), name);
		await setAppearance(appearance);
		await expect.poll(() => color("--on-surface")).toBe("#f5f5f5");
		expect(await color("--surface")).toBe("#191919");
		expect(await color("--surface-panel")).toBe("#141414");
		expect(await color("--primary")).toBe("#1372da");
		expect(await color("--editor-surface")).toBe("#191919");
		await setAppearance({ ...appearance, mode: "light" });
		await expect.poll(() => color("--surface")).toBe("#ffffff");
		expect(await color("--surface-panel")).toBe("#fcfcfc");
		expect(await color("--primary")).toBe("#1680f3");
		expect(await color("--editor-surface")).toBe("#ffffff");
		await setAppearance({
			...appearance,
			dark: { background: "#102030", foreground: "#ddeeff", accent: "#abcdef", contrast: 50 },
		});
		await expect.poll(() => color("--surface")).toBe("#102030");
		expect(await color("--on-surface")).toBe("#ddeeff");
		const chosenPreviousColors = { ...appearance, paletteVersion: 2 as const };
		await setAppearance(chosenPreviousColors);
		await expect.poll(() => color("--on-surface")).toBe("#e2e2e2");
	} finally {
		await page.close();
		await browser.close();
	}
}, 30000);
