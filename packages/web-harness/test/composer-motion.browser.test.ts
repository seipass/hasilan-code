import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect, it } from "vitest";

it("resizes the composer without animation while preserving input focus", async () => {
	const bundle = await build({
		stdin: {
			resolveDir: fileURLToPath(new URL("../", import.meta.url)),
			loader: "tsx",
			contents: `
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useComposerSize } from "./src/client/use-composer-size.ts";
function Fixture() {
 const [text, setText] = useState("");
 const input = useRef(null);
 useComposerSize(input, text);
 window.setDraft = value => flushSync(() => setText(value));
 return <div className="chat-column" style={{ width: "800px" }}>
  <div className="chat-pane">
   <div className="composer-area">
    <form className="composer">
     <ul className="composer-attachments"><li>Attachment</li></ul>
     <div className="composer-input-row">
      <textarea ref={input} aria-label="Draft" value={text} onChange={event => setText(event.target.value)} rows={2} />
     </div>
     <div id="toolbar" className="composer-footer">
      <div className="composer-footer-left">
       <button type="button" className="composer-attach-button">+</button>
      </div>
      <div className="composer-footer-right">
       <div className="model-control"><button type="button" className="composer-chip model-trigger">
        <span className="model-trigger-name">A model with a long name to truncate</span>
       </button></div>
       <div className="composer-usage-slot"><button type="button" className="cw-trigger">%</button></div>
       <div className="composer-delivery">
        <button type="button" className="stop-button">Stop</button>
        <button type="button" className="send-button">Send</button>
       </div>
      </div>
     </div>
    </form>
   </div>
  </div>
 </div>;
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
		"CleanAppearance.css",
		"GlassSurfaces.css",
		"WorkbenchAppearance.css",
		"ComposerLayout.css",
		"ComposerAttachments.css",
		"NoMotion.css",
	]
		.map((name) => readFileSync(fileURLToPath(new URL(`../src/client/${name}`, import.meta.url)), "utf8"))
		.join("\n");
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage({ reducedMotion: "no-preference" });
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.setContent(
			`<style>${css} #root { height: 600px; display: flex; flex-direction: column; justify-content: flex-end; }</style><div id="root"></div>`,
		);
		await page.addScriptTag({ content: bundle.outputFiles[0].text });
		const result = await page.evaluate(async () => {
			const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
			const setDraft = (window as unknown as { setDraft: (text: string) => void }).setDraft;
			const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
			const height = () => input.getBoundingClientRect().height;
			input.focus();
			const initial = height();
			setDraft("One\nTwo\nThree\nFour\nFive\nSix\nSeven\nEight");
			const opening: number[] = [];
			for (let index = 0; index < 6; index++) {
				await frame();
				opening.push(height());
			}
			const beforeEdit = height();
			setDraft("One\nTwo\nThree\nFour");
			await frame();
			return {
				initial,
				opening,
				beforeEdit,
				afterEdit: height(),
				animations: input.getAnimations().length,
				focused: document.activeElement === input,
			};
		});
		expect(new Set(result.opening.map(Math.round)).size).toBe(1);
		expect(result.opening[0]).toBeGreaterThan(result.initial);
		expect(result.afterEdit).toBeLessThan(result.beforeEdit);
		expect(result.animations).toBe(0);
		expect(result.focused).toBe(true);
		const input = page.getByRole("textbox", { name: "Draft" });
		await input.fill("First line");
		await input.press("End");
		await input.press("Shift+Enter");
		await input.pressSequentially("Second line");
		expect(await input.inputValue()).toBe("First line\nSecond line");
		expect(
			await input.evaluate(
				(element: HTMLTextAreaElement) =>
					document.activeElement === element && element.selectionStart === element.value.length,
			),
		).toBe(true);
		const wideInput = await input.boundingBox();
		const wideToolbar = await page.locator("#toolbar").boundingBox();
		const wideAttachment = await page.locator(".composer-attachments").boundingBox();
		const wideComposer = await page.locator(".composer").boundingBox();
		expect(wideInput!.y + wideInput!.height).toBeLessThanOrEqual(wideToolbar!.y);
		expect(wideAttachment!.y + wideAttachment!.height).toBeLessThanOrEqual(wideInput!.y);
		expect(wideToolbar!.x + wideToolbar!.width).toBeLessThanOrEqual(wideComposer!.x + wideComposer!.width);
		const attach = await page.locator(".composer-attach-button").boundingBox();
		const model = await page.locator(".model-trigger").boundingBox();
		expect(attach!.x + attach!.width).toBeLessThan(model!.x);
		await page.locator(".chat-column").evaluate((element: HTMLElement) => {
			element.style.width = "500px";
		});
		const narrowInput = await input.boundingBox();
		const narrowToolbar = await page.locator("#toolbar").boundingBox();
		const narrowAttachment = await page.locator(".composer-attachments").boundingBox();
		expect(narrowAttachment!.y + narrowAttachment!.height).toBeLessThanOrEqual(narrowInput!.y);
		expect(narrowInput!.y + narrowInput!.height).toBeLessThanOrEqual(narrowToolbar!.y);
		expect(await input.evaluate((element) => document.activeElement === element)).toBe(true);
		await page.locator(".chat-column").evaluate((element: HTMLElement) => {
			element.style.width = "320px";
		});
		const compactComposer = await page.locator(".composer").boundingBox();
		const compactAttach = await page.locator(".composer-attach-button").boundingBox();
		const compactModel = await page.locator(".model-trigger").boundingBox();
		const compactSend = await page.locator(".send-button").boundingBox();
		expect(compactAttach!.x + compactAttach!.width).toBeLessThanOrEqual(compactModel!.x);
		expect(compactSend!.x + compactSend!.width).toBeLessThanOrEqual(compactComposer!.x + compactComposer!.width);
		await page.emulateMedia({ reducedMotion: "reduce" });
		await input.fill("One\nTwo\nThree\nFour\nFive\nSix\nSeven\nEight\nNine");
		expect(await input.evaluate((element) => element.getAnimations().length)).toBe(0);
	} finally {
		await browser.close();
	}
}, 30000);
