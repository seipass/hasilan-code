import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect, it } from "vitest";

it("opens and closes the session import dialog continuously", async () => {
	const bundle = await build({
		stdin: {
			resolveDir: fileURLToPath(new URL("../", import.meta.url)),
			loader: "tsx",
			contents: `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Presence } from "./src/client/Motion.tsx";
import { SessionImportDialog } from "./src/client/SessionImportDialog.tsx";
window.fetch = async () => new Response(JSON.stringify({ paths: [], warnings: [], candidates: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
function Fixture() {
 const [open, setOpen] = useState(false);
 window.openImport = () => setOpen(true);
 return <><button id="launch" onClick={() => setOpen(true)}>Open</button><Presence show={open}><div className="motion-contents"><SessionImportDialog workspace={{ workspaceId: "workspace", path: "C:/workspace" }} onClose={() => setOpen(false)} onImported={() => {}} onFile={() => {}} /></div></Presence></>;
}
createRoot(document.getElementById("root")).render(<Fixture />);
`,
		},
		bundle: true,
		write: false,
		jsx: "automatic",
		loader: { ".css": "empty", ".module.css": "empty" },
		format: "iife",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	const css = ["styles.css", "Motion.css", "SessionImportDialog.css", "CleanAppearance.css", "NoMotion.css"]
		.map((name) => readFileSync(fileURLToPath(new URL(`../src/client/${name}`, import.meta.url)), "utf8"))
		.join("\n");
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage({ reducedMotion: "no-preference" });
		await page.setContent(`<style>${css}</style><div id="root"></div>`);
		await page.addScriptTag({ content: bundle.outputFiles[0].text });
		const result = await page.evaluate(async () => {
			const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
			document.getElementById("launch")!.click();
			await frame();
			await frame();
			const dialog = document.querySelector<HTMLDialogElement>(".session-import-dialog")!;
			const opacity = () => Number.parseFloat(getComputedStyle(dialog).opacity);
			const opening: number[] = [];
			for (let index = 0; index < 4; index++) {
				await frame();
				opening.push(opacity());
			}
			const beforeClose = opacity();
			dialog.querySelector<HTMLElement>("[aria-label='セッション引き継ぎを閉じる']")!.click();
			await frame();
			const afterClose = opacity();
			(window as unknown as { openImport: () => void }).openImport();
			await frame();
			return { opening, beforeClose, afterClose, afterReopen: opacity(), open: dialog.open };
		});
		expect(result.opening.at(-1)).toBeGreaterThan(result.opening[0]);
		expect(Math.abs(result.afterClose - result.beforeClose), JSON.stringify(result)).toBeLessThan(0.3);
		expect(result.afterReopen, JSON.stringify(result)).toBeGreaterThan(0.02);
		expect(Math.abs(result.afterReopen - result.afterClose), JSON.stringify(result)).toBeLessThan(0.3);
		expect(result.open).toBe(true);
		await page.getByRole("button", { name: "セッション引き継ぎを閉じる" }).click();
		await expect.poll(() => page.locator(".session-import-dialog").count()).toBe(0);
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.locator("#launch").click();
		expect(
			await page
				.locator(".session-import-dialog")
				.evaluate((element) => getComputedStyle(element).transitionProperty),
		).toBe("none");
		await page.getByRole("button", { name: "セッション引き継ぎを閉じる" }).click();
		await expect.poll(() => page.locator(".session-import-dialog").count()).toBe(0);
	} finally {
		await browser.close();
	}
}, 30000);

it("supports keyboard navigation, source chips, existing/mismatch badges, summary preview, and mobile back navigation", async () => {
	const bundle = await build({
		stdin: {
			resolveDir: fileURLToPath(new URL("../", import.meta.url)),
			loader: "tsx",
			contents: `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Presence } from "./src/client/Motion.tsx";
import { SessionImportDialog, SessionImportNoticeBanner } from "./src/client/SessionImportDialog.tsx";

const calls = [];
window.__calls = calls;
window.__existing = [];
window.__imported = [];
const candidates = [
	{
		candidateId: "cand-1",
		source: "codex",
		sourceSessionId: "codex-session-0001",
		title: "Auth refactor",
		cwd: "/repo/a",
		updatedAt: "2026-12-27T10:00:00.000Z",
		workspaceMatch: "exact",
		existingImport: {
			sessionId: "existing-1",
			workspaceId: "workspace",
			title: "Auth refactor",
			importedAt: "2026-12-27T09:00:00.000Z",
		},
	},
	{
		candidateId: "cand-2",
		source: "claude-code",
		sourceSessionId: "claude-session-0002",
		title: "Other folder task",
		cwd: "/other/repo",
		updatedAt: "2026-12-27T11:00:00.000Z",
		workspaceMatch: "mismatch",
		existingImport: {
			sessionId: "existing-2",
			workspaceId: "other-workspace",
			title: "Other folder task",
			importedAt: "2026-12-27T08:00:00.000Z",
		},
	},
];
window.fetch = async (url, init) => {
	const body = init?.body ? JSON.parse(String(init.body)) : undefined;
	calls.push({ url: String(url), body });
	if (url === "/api/session-imports/discover") {
		return new Response(JSON.stringify({
			paths: ["/home/.codex/sessions", "/home/.claude/projects"],
			warnings: [],
			sourceCounts: { codex: 1, "claude-code": 1 },
			roots: [
				{ source: "codex", path: "/home/.codex/sessions", exists: true, readable: true, scannedFiles: 1, errorCount: 0, truncated: false },
				{ source: "claude-code", path: "/home/.claude/projects", exists: true, readable: true, scannedFiles: 1, errorCount: 0, truncated: false },
			],
			candidates: body?.includeAllWorkspaces ? candidates : [candidates[0]],
		}), { status: 200, headers: { "Content-Type": "application/json" } });
	}
	if (url === "/api/session-imports/preview") {
		const entry = candidates.find((item) => item.candidateId === body?.candidateId) ?? candidates[0];
		const isFirst = entry.candidateId === "cand-1";
		return new Response(JSON.stringify({
			...entry,
			existingImport: entry.existingImport ? { ...entry.existingImport, sameRevision: isFirst ? false : true } : undefined,
			revision: "rev-1",
			messageCount: 12,
			warnings: [],
			summary: isFirst
				? {
					activeMessageCount: 2,
					archivedMessageCount: 0,
					userMessageCount: 1,
					assistantMessageCount: 1,
					contextMessageCount: 0,
					toolCallCount: 0,
					attachmentCount: 0,
					unavailableAttachmentCount: 0,
					previewTruncated: true,
				}
				: {
					activeMessageCount: 10,
					archivedMessageCount: 2,
					userMessageCount: 5,
					assistantMessageCount: 5,
					contextMessageCount: 2,
					toolCallCount: 3,
					attachmentCount: 1,
					unavailableAttachmentCount: 1,
					previewTruncated: true,
				},
			messages: [
				{ role: "user", text: "Check tool output" },
				{
					role: "assistant",
					text: "Done checking.",
					content: [
						{ type: "toolCall", id: "t1", name: "read_file", arguments: {} },
						{ type: "attachment", kind: "image", name: "shot.png", mimeType: "image/png", unavailable: "missing" },
					],
				},
			],
		}), { status: 200, headers: { "Content-Type": "application/json" } });
	}
	if (url === "/api/session-imports") {
		return new Response(JSON.stringify({
			session: { sessionId: "imported-1", workspaceId: "workspace", title: "Other folder task" },
			workspace: { workspaceId: "workspace", path: "/repo/a" },
			deduplicated: false,
			warnings: ["添付 1 件を取得できませんでした。"],
		}), { status: 201, headers: { "Content-Type": "application/json" } });
	}
	return new Response("{}", { status: 404 });
};
function Fixture() {
	const [open, setOpen] = useState(true);
	const [sessionId, setSessionId] = useState();
	return (
		<>
			<button id="reopen" onClick={() => setOpen(true)}>Reopen</button>
			<SessionImportNoticeBanner sessionId={sessionId} />
			<Presence show={open}>
				<div className="motion-contents">
					<SessionImportDialog
						workspace={{ workspaceId: "workspace", path: "/repo/a" }}
						open={open}
						onClose={() => setOpen(false)}
						onSelectExisting={(id, ws) => { window.__existing.push({ id, ws }); }}
						onImported={(session) => { window.__imported.push(session.sessionId); setSessionId(session.sessionId); setOpen(false); }}
						onFile={() => {}}
					/>
				</div>
			</Presence>
		</>
	);
}
createRoot(document.getElementById("root")).render(<Fixture />);
`,
		},
		bundle: true,
		write: false,
		jsx: "automatic",
		loader: { ".css": "empty", ".module.css": "empty" },
		format: "iife",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	const css = [
		"styles.css",
		"Motion.css",
		"Select.css",
		"SessionImportDialog.css",
		"CleanAppearance.css",
		"Mobile.css",
		"NoMotion.css",
	]
		.map((name) => readFileSync(fileURLToPath(new URL(`../src/client/${name}`, import.meta.url)), "utf8"))
		.join("\n");
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
		await page.setContent(`<style>${css}</style><div id="root"></div>`);
		await page.addScriptTag({ content: bundle.outputFiles[0].text });

		// Wait for initial discovery with default "all" source: omitted sameRevision renders neutral "引き継ぎ済み"
		await page.getByRole("option", { name: /Auth refactor/ }).waitFor();
		const discoverBadge = page
			.getByRole("option", { name: /Auth refactor/ })
			.locator(".session-import-chip", { hasText: "引き継ぎ済み" });
		await discoverBadge.waitFor();
		expect(await discoverBadge.getAttribute("class")).not.toContain("is-warning");
		expect(await discoverBadge.getAttribute("class")).not.toContain("is-done");

		// Preview returning sameRevision: false updates candidate badge to "更新あり" and shows body-only truncation wording
		await page.getByRole("option", { name: /Auth refactor/ }).click();
		await page.getByText("長文メッセージを一部省略して表示中（全 2件）").waitFor();
		await page
			.getByRole("option", { name: /Auth refactor/ })
			.locator(".session-import-chip.is-warning", { hasText: "更新あり" })
			.waitFor();

		// Verify single tab stop (roving tabIndex) inside listbox
		await page.getByLabel("他のワークスペースも含める").check();
		await page.getByRole("option", { name: /Other folder task/ }).waitFor();
		const tabStops = await page.locator(".session-import-candidates > [role='option'][tabindex='0']").count();
		expect(tabStops).toBe(1);

		// Keyboard navigation selects second candidate and loads preview summary + badges + other-workspace existing banner
		await page.getByRole("option", { name: /Auth refactor/ }).focus();
		await page.keyboard.press("ArrowDown");
		await page.getByRole("heading", { name: "Other folder task" }).waitFor();
		await page.getByText("別ワークスペースに引き継ぎ済みの会話があります。").waitFor();
		await page.getByText("有効 10件").waitFor();
		await page.getByText("ツール 3件").waitFor();
		await page.getByText("取得不可の添付 1件").waitFor();
		await page.getByText("先頭 8件を省略し、直近 2件を表示中（全 10件） · 長文メッセージは一部省略").waitFor();
		await page.getByText("ツール: read_file").waitFor();
		await page.getByText("添付取得不可: shot.png").waitFor();

		// Import mismatched session (existing in other workspace) passes allowWorkspaceMismatch: true and no forceReimport
		await page.getByRole("button", { name: "このセッションを引き継ぐ" }).click();
		await page.getByText("読み込み時の注意（1件）").waitFor();
		const importCall = await page.evaluate(() => {
			const calls = (window as unknown as { __calls: { url: string; body?: Record<string, unknown> }[] }).__calls;
			return calls.find((call) => call.url === "/api/session-imports");
		});
		expect(importCall?.body?.allowWorkspaceMismatch).toBe(true);
		expect(importCall?.body?.forceReimport).toBeUndefined();

		// Mobile master/detail back button
		await page.setViewportSize({ width: 390, height: 844 });
		await page.locator("#reopen").click();
		await page.getByRole("option", { name: /Auth refactor/ }).click();
		await page.getByRole("button", { name: "一覧に戻る" }).waitFor();
		await page.getByRole("button", { name: "一覧に戻る" }).click();
		await expect.poll(() => page.getByRole("option", { name: /Auth refactor/ }).isVisible()).toBe(true);
	} finally {
		await browser.close();
	}
}, 30000);
