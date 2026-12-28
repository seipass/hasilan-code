import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HarnessModeControl } from "../src/client/HarnessModeControl.tsx";
import { BUILTIN_CLIENT_PLUGINS, resolveActiveHarnessModes } from "../src/client/plugins/registry.tsx";
import { FREEHAND_ID } from "../src/shared/plugin-profile.ts";

describe("HarnessModeControl plugin extensibility", () => {
	it("renders Standard, Minimal, and Freehand in order right of Minimal when freehand plugin is active", () => {
		const extraModes = resolveActiveHarnessModes([FREEHAND_ID], BUILTIN_CLIENT_PLUGINS);
		expect(extraModes).toEqual([
			{
				id: "freehand",
				label: "Freehand",
				title: "Freehand: bash 単一ツール・自己コンテキスト管理・CLI 経由の Goal/サブエージェント操作",
				order: 10,
			},
		]);

		const html = renderToStaticMarkup(
			<HarnessModeControl
				mode="freehand"
				minimalTools={["bash"]}
				extraModes={extraModes}
				isExternal={false}
				onChangeMode={() => {}}
				onChangeMinimalTools={() => {}}
			/>,
		);

		const standardIdx = html.indexOf(">Standard<");
		const minimalIdx = html.indexOf(">Minimal<");
		const freehandIdx = html.indexOf(">Freehand<");
		expect(standardIdx).toBeGreaterThan(-1);
		expect(minimalIdx).toBeGreaterThan(standardIdx);
		expect(freehandIdx).toBeGreaterThan(minimalIdx);
		expect(html).toContain('data-mode="freehand"');
		expect(html).toMatch(/class="harness-mode-option is-active"[^>]*aria-pressed="true"[^>]*>Freehand</);
		expect(html).not.toContain("harness-mode-tools-trigger");
	});

	it("hides Freehand when extraModes is empty or the plugin is disabled", () => {
		const extraModes = resolveActiveHarnessModes([], BUILTIN_CLIENT_PLUGINS);
		expect(extraModes).toEqual([]);

		const html = renderToStaticMarkup(
			<HarnessModeControl
				mode="standard"
				minimalTools={["bash"]}
				extraModes={extraModes}
				isExternal={false}
				onChangeMode={() => {}}
				onChangeMinimalTools={() => {}}
			/>,
		);

		expect(html).toContain(">Standard<");
		expect(html).toContain(">Minimal<");
		expect(html).not.toContain("Freehand");
		expect(html).toMatch(/class="harness-mode-option is-active"[^>]*aria-pressed="true"[^>]*>Standard</);
	});

	it("merges server-provided harnessModes without duplicating client contributions and skips reserved ids", () => {
		const extraModes = resolveActiveHarnessModes(
			[FREEHAND_ID],
			BUILTIN_CLIENT_PLUGINS,
			[
				{ id: "standard", label: "Override", description: "Should be ignored", order: 0 },
				{ id: "minimal", label: "Override", description: "Should be ignored", order: 0 },
				{ id: "freehand", label: "Freehand Server", description: "Server copy", order: 99 },
				{ id: "zeta-mode", label: "Zeta", description: "Custom server mode", order: 20 },
			],
		);

		expect(extraModes).toEqual([
			{
				id: "freehand",
				label: "Freehand",
				title: "Freehand: bash 単一ツール・自己コンテキスト管理・CLI 経由の Goal/サブエージェント操作",
				order: 10,
			},
			{
				id: "zeta-mode",
				label: "Zeta",
				title: "Custom server mode",
				order: 20,
			},
		]);
	});

	it("returns null in compact variant when an external agent is active", () => {
		const html = renderToStaticMarkup(
			<HarnessModeControl
				variant="compact"
				mode="standard"
				minimalTools={["bash"]}
				isExternal={true}
				onChangeMode={() => {}}
				onChangeMinimalTools={() => {}}
			/>,
		);
		expect(html).toBe("");
	});
});

describe("HarnessModeControl compact chat switcher", () => {
	let browser: Browser;
	let script: string;

	beforeAll(async () => {
		const bundle = await build({
			stdin: {
				resolveDir: fileURLToPath(new URL("../", import.meta.url)),
				loader: "tsx",
				contents: `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { HarnessModeControl } from "./src/client/HarnessModeControl.tsx";
const extraModes = [{ id: "freehand", label: "Freehand", title: "Freehand: bash 単一ツール・自己コンテキスト管理", order: 10 }];
function Fixture() {
	const [mode, setMode] = useState("standard");
	const [tools, setTools] = useState(["bash"]);
	const [running, setRunning] = useState(false);
	return (
		<div>
			<button type="button" id="toggle-running" onClick={() => setRunning((v) => !v)}>toggle</button>
			<output id="mode">{mode}</output>
			<output id="tools">{tools.join(",")}</output>
			<HarnessModeControl
				variant="compact"
				mode={mode}
				minimalTools={tools}
				extraModes={extraModes}
				isExternal={false}
				disabled={running}
				onChangeMode={setMode}
				onChangeMinimalTools={setTools}
			/>
		</div>
	);
}
createRoot(document.getElementById("root")!).render(<Fixture />);`,
			},
			bundle: true,
			write: false,
			jsx: "automatic",
			loader: { ".css": "empty", ".module.css": "empty" },
			format: "iife",
			define: { "process.env.NODE_ENV": '"production"' },
		});
		script = bundle.outputFiles[0].text;
		browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
	}, 30000);

	afterAll(async () => {
		await browser?.close();
	});

	async function openFixture(): Promise<Page> {
		const page = await browser.newPage({ reducedMotion: "reduce" });
		await page.route("http://fixture.test/harness-mode", (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto("http://fixture.test/harness-mode");
		await page.addScriptTag({ content: script });
		return page;
	}

	it("switches modes and edits minimal tools when idle", async () => {
		const page = await openFixture();
		try {
			const trigger = page.locator("button.harness-mode-compact-trigger");
			expect(await trigger.isDisabled()).toBe(false);
			expect(await trigger.textContent()).toContain("Standard");

			await trigger.click();
			const menu = page.getByRole("menu", { name: "ハーネスモード一覧" });
			await menu.waitFor({ state: "visible" });

			// Switch to Freehand closes popover immediately
			await page.getByRole("menuitemradio", { name: /Freehand/ }).click();
			expect(await page.locator("#mode").textContent()).toBe("freehand");
			await menu.waitFor({ state: "hidden" });

			// Switch to Minimal keeps popover open and reveals Minimal 許可ツール checklist
			await trigger.click();
			await page.getByRole("menuitemradio", { name: /Minimal/ }).click();
			expect(await page.locator("#mode").textContent()).toBe("minimal");
			await page.getByText("Minimal 許可ツール").waitFor({ state: "visible" });

			await page.getByRole("checkbox", { name: /read/ }).check();
			expect(await page.locator("#tools").textContent()).toContain("read");

			// Reset to default bash
			await page.getByRole("button", { name: "既定 (bash)" }).click();
			expect(await page.locator("#tools").textContent()).toBe("bash");

			// Close via Escape
			await page.keyboard.press("Escape");
			await menu.waitFor({ state: "hidden" });
		} finally {
			await page.close();
		}
	});

	it("locks the compact trigger and closes an open popover when AI is running (disabled=true)", async () => {
		const page = await openFixture();
		try {
			const trigger = page.locator("button.harness-mode-compact-trigger");
			await trigger.click();
			const dialog = page.getByRole("dialog", { name: "ハーネスモードを選択" });
			await dialog.waitFor({ state: "visible" });

			await page.locator("#toggle-running").click();
			await dialog.waitFor({ state: "hidden" });
			expect(await trigger.isDisabled()).toBe(true);
			expect(await trigger.getAttribute("title")).toBe("AI 実行中はモードを変更できません");
		} finally {
			await page.close();
		}
	});
});
