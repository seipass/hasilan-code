import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { extractFencedCode, MarkdownCodeBlock } from "../src/client/MarkdownCodeBlock.tsx";

describe("MarkdownCodeBlock", () => {
	it("extracts language and trims trailing newline from fenced code elements", () => {
		const codeEl = createElement("code", { className: "language-TypeScript" }, "const x = 1;\n");
		expect(extractFencedCode(codeEl)).toEqual({ code: "const x = 1;", language: "typescript" });
	});

	it("renders language badge, wrap toggle, copy button, and highlightable pre/code block", () => {
		const html = renderToStaticMarkup(createElement(MarkdownCodeBlock, { code: "const answer = 42;", language: "typescript" }));
		expect(html).toContain("md-codeblock-header");
		expect(html).toContain(">typescript<");
		expect(html).toContain("折り返し");
		expect(html).toContain("コピー");
		expect(html).toContain('class="md-codeblock-pre files-highlight"');
		expect(html).toContain("const answer = 42;");
	});
});
