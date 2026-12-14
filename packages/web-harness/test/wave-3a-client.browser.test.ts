import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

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
import { ChatPane } from "./src/client/ChatPane.tsx";
import { Conversation } from "./src/client/Conversation.tsx";
import { LayoutSwitcherOverlay } from "./src/client/LayoutSwitcherOverlay.tsx";
import { AgentWorktreeInspector } from "./src/client/SwarmBoard.tsx";
import { UpdateSettings } from "./src/client/UpdateSettings.tsx";
import { useUpdateState } from "./src/client/updates.ts";
import { useChannel } from "./src/client/subscriptions.ts";
import { preferences } from "./src/client/preferences.ts";
const noop = () => {};
function Updates() {
 return <UpdateSettings updater={useUpdateState()} />;
}
function Layout() {
 const [open, setOpen] = useState(false);
 const [current, setCurrent] = useState("standard");
 return <><button onClick={() => setOpen(true)}>Open layout</button><output>{current}</output>
 <LayoutSwitcherOverlay open={open} current={current} canvasEnabled onSelect={setCurrent} onClose={() => setOpen(false)} /></>;
}
function Channel({ channel, id }) {
 const state = useChannel(channel, id);
 return <output id={id}>{state.connection}{state.error && ": " + state.error}</output>;
}
function Chat() {
 return <ChatPane draftKey="test" workspaceId="workspace" connected gitSummaryManaged homeDashboard={<div>Home</div>}
 onSend={async () => { throw new Error("Unexpected send") }} onPendingInputAction={async () => {}}
 onFile={noop} onStop={noop} onParent={noop} onDraftInserted={noop} onModelSelect={noop} onProviderSettings={noop} />;
}
function Find() {
 preferences.setItem("pi-web-beta-turn-activity", "true");
 const messages = [{ messageId: "m1", role: "assistant", runId: "r1", partial: false, content: [
  { type: "thinking", thinking: "This long opening sentence is the summary displayed in the timeline. The hidden search target is orbit-marmot." }
 ] }];
 return <Conversation messages={messages} tools={[]} onFile={noop} followRequest={0} findOpen />;
}
const fixtures = {
 updates: <Updates />,
 layout: <Layout />,
 worktree: <AgentWorktreeInspector sessionId="agent" worktree="active" busy={false} />,
 subscriptions: <><Channel channel="session" id="one" /><Channel channel="workspace" id="two" /><Channel channel="session" id="three" /></>,
 mention: <Chat />,
 find: <Find />,
};
createRoot(document.getElementById("root")).render(fixtures[location.pathname.slice(1)]);`,
		},
		bundle: true,
		write: false,
		jsx: "automatic",
		loader: { ".css": "empty", ".module.css": "empty" },
		format: "iife",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	script = bundle.outputFiles[0].text;
	browser = await chromium.launch({ headless: true });
}, 30000);

afterAll(async () => {
	await browser?.close();
});

async function openFixture(name: string, setup?: (page: Page) => Promise<unknown>) {
	const page = await browser.newPage({ reducedMotion: "reduce" });
	await page.route(`http://fixture.test/${name}`, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: '<div id="root"></div>',
		}),
	);
	await setup?.(page);
	await page.goto(`http://fixture.test/${name}`);
	await page.addScriptTag({ content: script });
	return page;
}

it("routes correlated errors, accepts pending unscoped errors, and times out missing snapshots", async () => {
	const page = await openFixture("subscriptions", async (fixture) => {
		await fixture.clock.install();
		await fixture.routeWebSocket("**/api/events", (socket) => {
			socket.onMessage((message) => {
				if (typeof message !== "string") return;
				const request = JSON.parse(message) as { type?: string; id?: string };
				if (request.type !== "subscribe") return;
				if (request.id === "three") {
					socket.send(JSON.stringify({ type: "error", message: "Unscoped rejection" }));
					return;
				}
				if (request.id !== "one") return;
				socket.send(JSON.stringify({ type: "error", channel: "session", id: "other", message: "Wrong session" }));
				socket.send(JSON.stringify({ type: "error", channel: "session", id: "one", message: "Rejected session" }));
			});
		});
	});
	try {
		await expect.poll(() => page.locator("#one").textContent()).toBe("disconnected: Rejected session");
		await expect.poll(() => page.locator("#three").textContent()).toBe("disconnected: Unscoped rejection");
		expect(await page.locator("#two").textContent()).toBe("connecting");
		await page.clock.fastForward(15100);
		await expect.poll(() => page.locator("#two").textContent()).toContain("購読データを受信できませんでした");
	} finally {
		await page.close();
	}
});

it("retries failed and invalid initial update loads using GET", async () => {
	let requests = 0;
	const page = await openFixture("updates", (fixture) =>
		fixture.route("**/api/updates", (route) => {
			requests++;
			expect(route.request().method()).toBe("GET");
			if (requests === 1) return route.fulfill({ status: 500, json: { error: "offline" } });
			if (requests === 2) return route.fulfill({ json: {} });
			return route.fulfill({
				json: {
					runtime: "web",
					currentVersion: "0.3.0",
					status: "up-to-date",
					autoUpdate: true,
					canAutoInstall: false,
				},
			});
		}),
	);
	try {
		const retry = page.getByRole("button", { name: "再試行" });
		await retry.click();
		await expect.poll(() => page.getByRole("alert").textContent()).toContain("形式が正しくありません");
		await retry.click();
		await expect.poll(() => page.locator(".credential-status").getAttribute("data-status")).toBe("up-to-date");
		expect(requests).toBe(3);
	} finally {
		await page.close();
	}
});

it("moves and traps tile focus, activates with Space, and restores focus", async () => {
	const page = await openFixture("layout");
	try {
		const opener = page.getByRole("button", { name: "Open layout" });
		await opener.click();
		const focused = () => page.locator(":focus").textContent();
		expect(await focused()).toContain("標準");
		await page.keyboard.press("ArrowDown");
		expect(await focused()).toContain("エディタ");
		await page.keyboard.press("End");
		await page.keyboard.press("Tab");
		expect(await focused()).toContain("集中");
		await page.keyboard.press("Shift+Tab");
		expect(await focused()).toContain("キャンバス");
		await page.keyboard.press("Space");
		expect(await page.locator("output").textContent()).toBe("canvas");
		expect(await focused()).toBe("Open layout");
		await opener.click();
		await page.keyboard.press("Escape");
		expect(await focused()).toBe("Open layout");
	} finally {
		await page.close();
	}
});

it("keeps a failed worktree diff idle until explicitly retried", async () => {
	let requests = 0;
	const page = await openFixture("worktree", (fixture) =>
		fixture.route("**/api/work/agent/diff", (route) => {
			requests++;
			return requests === 1
				? route.fulfill({ status: 500, json: { error: "Worktree unavailable" } })
				: route.fulfill({ json: { status: "active", diff: "", changed: false, truncated: false } });
		}),
	);
	try {
		await page.locator("summary").click();
		await expect.poll(() => page.getByRole("alert").textContent()).toBe("Worktree unavailable");
		expect(requests).toBe(1);
		await page.getByRole("button", { name: "再試行" }).click();
		await page.getByText("未採用の変更はありません。").waitFor();
		expect(requests).toBe(2);
	} finally {
		await page.close();
	}
});

it("does not insert old mention results while a replacement query is pending", async () => {
	let resolveSearch = () => {};
	const pending = new Promise<void>((resolve) => {
		resolveSearch = resolve;
	});
	const page = await openFixture("mention", async (fixture) => {
		await fixture.route("**/api/workspaces/workspace/file-search?*", async (route) => {
			const query = new URL(route.request().url()).searchParams.get("q");
			if (query === "ab") await pending;
			const path = query === "ab" ? "ab.txt" : "alpha.txt";
			await route.fulfill({ json: [{ path, name: path, kind: "file" }] });
		});
	});
	try {
		const composer = page.getByRole("combobox", { name: "メッセージ" });
		await composer.pressSequentially("@a");
		await page.getByRole("option", { name: "alpha.txt" }).waitFor();
		expect(await page.locator(".chat-pane").getAttribute("data-picker-open")).toBe("true");
		await composer.press("b");
		await composer.press("Enter");
		expect(await composer.inputValue()).toBe("@ab");
		expect(await page.getByRole("option", { name: "alpha.txt" }).count()).toBe(0);
		resolveSearch();
		await page.getByRole("option", { name: "ab.txt" }).waitFor();
		await composer.press("Enter");
		expect(await composer.inputValue()).toBe("@ab.txt ");
	} finally {
		resolveSearch();
		await page.close();
	}
});

it("reveals a search result inside a collapsed activity block", async () => {
	const page = await openFixture("find");
	try {
		const activity = page.locator("details.turn-activity");
		await activity.waitFor();
		expect(await activity.getAttribute("open")).toBeNull();
		await page.getByRole("searchbox").fill("orbit-marmot");
		await expect.poll(() => activity.getAttribute("open")).not.toBeNull();
		await expect.poll(() => page.evaluate(() => CSS.highlights.has("conversation-find-current"))).toBe(true);
	} finally {
		await page.close();
	}
});
