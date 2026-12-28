import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionCheckpoint } from "../src/shared/session-checkpoints.ts";

const overviewCss = readFileSync(
	fileURLToPath(new URL("../src/client/SessionOverview.css", import.meta.url)),
	"utf8",
);

function makeCheckpoints(count = 8): SessionCheckpoint[] {
	const base = Date.now() - 10 * 60_000;
	return Array.from({ length: count }, (_, idx) => ({
		id: `cp-${idx + 1}`,
		runId: `run-${idx + 1}-abcdef`,
		createdAt: new Date(base + idx * 60_000).toISOString(),
		label: `ターン ${idx + 1}`,
		leafId: `leaf-${idx + 1}`,
		...(idx % 2 === 0 ? { gitTree: `tree-${idx + 1}` } : {}),
		...(idx === count - 1 ? { safetyBackup: true } : {}),
	}));
}

describe("CheckpointBar redesigned card", () => {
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
import { CheckpointBar, CHECKPOINTS_TOGGLE_EVENT } from "./src/client/CheckpointControls.tsx";
import { createClientEventBus } from "./src/client/plugins/host.ts";
const events = createClientEventBus();
function Fixture({ narrow, runningInit }) {
	const [running, setRunning] = useState(runningInit);
	const [selected, setSelected] = useState("");
	return (
		<div>
			<button type="button" id="toggle-event" onClick={() => events.emit(CHECKPOINTS_TOGGLE_EVENT, { sessionId: "sess-1" })}>cmd</button>
			<button type="button" id="toggle-running" onClick={() => setRunning((v) => !v)}>run</button>
			<output id="selected">{selected}</output>
			<div className={narrow ? "session-overview-floating-slot" : "session-overview-rail"}>
				<CheckpointBar
					sessionId="sess-1"
					sessionRunning={running}
					events={events}
					onSelectSession={(sid, wid) => { setSelected(sid + ":" + (wid ?? "")); return true; }}
				/>
			</div>
		</div>
	);
}
const params = new URLSearchParams(location.search);
createRoot(document.getElementById("root")!).render(
	<Fixture narrow={params.get("narrow") === "1"} runningInit={params.get("running") === "1"} />
);`,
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

	async function openFixture(options: {
		checkpoints?: SessionCheckpoint[];
		narrow?: boolean;
		running?: boolean;
		onRestore?: (cpId: string, body: unknown) => { status?: number; json: unknown };
		onFork?: (body: unknown) => unknown;
	}): Promise<Page> {
		const page = await browser.newPage({ reducedMotion: "reduce" });
		const checkpoints = options.checkpoints ?? makeCheckpoints(8);
		await page.route("http://fixture.test/checkpoints**", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: `<style>${overviewCss}</style><div id="root"></div>`,
			}),
		);
		await page.route("**/api/sessions/sess-1/checkpoints", (route) =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ checkpoints }),
			}),
		);
		await page.route("**/api/sessions/sess-1/checkpoints/*/restore", async (route) => {
			const match = /\/checkpoints\/([^/]+)\/restore$/.exec(new URL(route.request().url()).pathname);
			const cpId = match ? decodeURIComponent(match[1]) : "";
			const body = route.request().postDataJSON();
			const reply = options.onRestore
				? options.onRestore(cpId, body)
				: {
						json: {
							changedPaths: ["a.ts", "b.ts"],
							safetyBackupId: "backup-99",
						},
					};
			await route.fulfill({
				status: reply.status ?? 200,
				contentType: "application/json",
				body: JSON.stringify(reply.json),
			});
		});
		await page.route("**/api/sessions/sess-1/fork", async (route) => {
			const body = route.request().postDataJSON();
			const json = options.onFork
				? options.onFork(body)
				: {
						session: { sessionId: "forked-2" },
						workspace: { id: "ws-1" },
					};
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(json),
			});
		});

		const qs = new URLSearchParams();
		if (options.narrow) qs.set("narrow", "1");
		if (options.running) qs.set("running", "1");
		await page.goto(`http://fixture.test/checkpoints?${qs.toString()}`);
		await page.addScriptTag({ content: script });
		return page;
	}

	it("renders collapsed by default with badge count, expands newest first capped at 6 with すべて表示 toggle", async () => {
		const page = await openFixture({});
		try {
			const card = page.locator("[data-checkpoints-card]");
			await card.waitFor({ state: "visible" });
			expect(await card.getAttribute("data-open")).toBe("false");
			const header = page.getByRole("button", { name: /チェックポイント/ });
			expect(await header.getAttribute("aria-expanded")).toBe("false");
			expect(await header.textContent()).toContain("8");
			// No noisy always-visible refresh button
			expect(await page.getByRole("button", { name: "更新" }).count()).toBe(0);

			await header.click();
			expect(await header.getAttribute("aria-expanded")).toBe("true");
			expect(await card.getAttribute("data-open")).toBe("true");

			const items = card.locator("ul > li");
			expect(await items.count()).toBe(6);
			// Newest first (ターン 8 before ターン 7)
			expect(await items.nth(0).textContent()).toContain("ターン 8");
			expect(await items.nth(0).textContent()).toContain("安全");
			expect(await items.nth(1).textContent()).toContain("ターン 7");

			await page.getByRole("button", { name: "すべて表示（8件）" }).click();
			expect(await items.count()).toBe(8);
		} finally {
			await page.close();
		}
	});

	it("selects a checkpoint, chooses restore scope, executes restore, undoes via safety backup, and dismisses banner", async () => {
		const restoreCalls: Array<{ cpId: string; mode: string }> = [];
		const page = await openFixture({
			onRestore: (cpId, body) => {
				const mode = (body as { mode: string }).mode;
				restoreCalls.push({ cpId, mode });
				return {
					json: {
						changedPaths: ["src/app.ts"],
						safetyBackupId: restoreCalls.length === 1 ? "backup-100" : undefined,
					},
				};
			},
		});
		try {
			const card = page.locator("[data-checkpoints-card]");
			await page.getByRole("button", { name: /チェックポイント/ }).click();
			// cp-7 has gitTree (index 6 % 2 === 0)
			await page.getByRole("button", { name: /ターン 7/ }).click();
			await page.getByText("復元前に現在の状態を安全バックアップします").waitFor({ state: "visible" });

			// Switch scope to ファイルのみ
			const filesRadio = page.getByRole("radio", { name: "ファイルのみ" });
			await filesRadio.click();
			expect(await filesRadio.getAttribute("aria-checked")).toBe("true");

			const statusBanner = card.getByRole("status");
			await page.getByRole("button", { name: "この時点へ復元" }).click();
			await statusBanner.waitFor({ state: "visible" });
			expect(await statusBanner.textContent()).toContain("ファイルを復元（1件変更）");
			expect(restoreCalls).toEqual([{ cpId: "cp-7", mode: "files" }]);

			// Undo using safety backup
			await page.getByRole("button", { name: "元に戻す" }).click();
			await page.waitForFunction(() => document.querySelector('[data-checkpoints-card] [role="status"]')?.textContent?.includes("会話とファイルを復元"));
			expect(restoreCalls).toEqual([
				{ cpId: "cp-7", mode: "files" },
				{ cpId: "backup-100", mode: "both" },
			]);

			// Dismiss banner
			await page.getByRole("button", { name: "通知を閉じる" }).click();
			expect(await statusBanner.count()).toBe(0);
		} finally {
			await page.close();
		}
	});

	it("forks from a selected checkpoint and disables restore while sessionRunning", async () => {
		const forkBodies: unknown[] = [];
		const page = await openFixture({
			running: true,
			onFork: (body) => {
				forkBodies.push(body);
				return {
					session: { sessionId: "sess-fork" },
					workspace: { id: "ws-9" },
				};
			},
		});
		try {
			await page.getByRole("button", { name: /チェックポイント/ }).click();
			await page.getByRole("button", { name: /ターン 8/ }).click();

			const restoreBtn = page.getByRole("button", { name: "この時点へ復元" });
			expect(await restoreBtn.isDisabled()).toBe(true);
			expect(await restoreBtn.getAttribute("title")).toBe("実行中は復元できません");

			const forkBtn = page.getByRole("button", { name: "ここから分岐" });
			expect(await forkBtn.isDisabled()).toBe(false);
			await forkBtn.click();
			await page.waitForFunction(() => document.querySelector("#selected")?.textContent === "sess-fork:ws-9");
			expect(forkBodies).toEqual([{ entryId: "leaf-8" }]);
		} finally {
			await page.close();
		}
	});

	it("stays hidden in narrow-mode floating slot until explicitly toggled via /checkpoints event", async () => {
		const page = await openFixture({ narrow: true });
		try {
			const card = page.locator("[data-checkpoints-card]");
			await card.waitFor({ state: "attached" });
			expect(await card.getAttribute("data-open")).toBe("false");
			expect(await card.isVisible()).toBe(false);

			await page.locator("#toggle-event").click();
			expect(await card.getAttribute("data-open")).toBe("true");
			expect(await card.isVisible()).toBe(true);

			await page.locator("#toggle-event").click();
			expect(await card.getAttribute("data-open")).toBe("false");
			expect(await card.isVisible()).toBe(false);
		} finally {
			await page.close();
		}
	});
});
