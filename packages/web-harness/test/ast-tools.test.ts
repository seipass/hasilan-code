import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { astToolsPlugin, createAstTools } from "../src/server/plugins/ast-tools.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import {
	type BuiltinPluginSpec,
	defineBuiltinPlugin,
	loadServerProfile,
} from "../src/server/plugins/server-profile.ts";
import { hashlinePlugin } from "../src/server/plugins/workspace-tools.ts";
import {
	AST_MAX_RESULT_BYTES,
	astEdit,
	astGrep,
	resolveAstBlock,
	resolveAstLanguage,
	SUPPORTED_AST_EXTENSIONS,
	SUPPORTED_AST_LANGUAGES,
} from "../src/server/tools/ast-engine.ts";
import { HashlineSession, resolveBlock } from "../src/server/tools/hashline/index.ts";
import { WorkspaceFiles } from "../src/server/workspace-files.ts";
import { AST_TOOLS_ID, HASHLINE_ID } from "../src/shared/plugin-profile.ts";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeWorkspace(initialFiles: Record<string, string> = {}) {
	const root = await mkdtemp(path.join(os.tmpdir(), "hcode-ast-"));
	tempDirs.push(root);
	for (const [rel, content] of Object.entries(initialFiles)) {
		const full = path.join(root, rel);
		await mkdir(path.dirname(full), { recursive: true });
		await writeFile(full, content, "utf8");
	}
	const files = new WorkspaceFiles();
	const workspace = await files.register(root);
	return { root, files, workspaceId: workspace.id };
}

function patch(name: string, tag: string, body: string): string {
	return `*** Begin Patch\n[${name}#${tag}]\n${body}\n*** End Patch\n`;
}

describe("ast-engine language support", () => {
	it("maps all built-in @ast-grep/napi languages and extensions", () => {
		expect(SUPPORTED_AST_LANGUAGES).toEqual(["TypeScript", "Tsx", "JavaScript", "Html", "Css"]);
		expect(SUPPORTED_AST_EXTENSIONS).toEqual(
			expect.arrayContaining([
				".ts",
				".mts",
				".cts",
				".tsx",
				".js",
				".jsx",
				".mjs",
				".cjs",
				".html",
				".htm",
				".css",
			]),
		);
		expect(resolveAstLanguage("a.ts")).toBe("TypeScript");
		expect(resolveAstLanguage("a.tsx")).toBe("Tsx");
		expect(resolveAstLanguage("a.js")).toBe("JavaScript");
		expect(resolveAstLanguage("a.html")).toBe("Html");
		expect(resolveAstLanguage("a.css")).toBe("Css");
		expect(resolveAstLanguage("a.unknown")).toBeUndefined();
		expect(resolveAstLanguage("a.custom", "typescript")).toBe("TypeScript");
		expect(() => resolveAstLanguage("a.ts", "cobol")).toThrow("Unsupported AST language");
	});
});

describe("astGrep", () => {
	it("matches structural patterns with single and multi metavariables including multibyte prefixes", async () => {
		const { root } = await makeWorkspace({
			"app.ts": 'const label = "日本語テスト";\nconsole.log(label, 1, 2);\nconsole.log("only");\n',
			"view.tsx": 'export function Card() {\n  return <div className="card"><span>hi</span></div>;\n}\n',
			"style.css": ".card {\n  color: red;\n  padding: 8px;\n}\n",
			"index.html": '<div class="card">\n  <span>hi</span>\n</div>\n',
		});

		const multi = await astGrep(root, { pattern: "console.log($$$ARGS)", paths: ["app.ts"] });
		expect(multi.totalMatched).toBe(2);
		expect(multi.matches[0]).toMatchObject({
			path: "app.ts",
			language: "TypeScript",
			kind: "call_expression",
			startLine: 2,
			text: "console.log(label, 1, 2)",
			captures: { ARGS: "label, 1, 2" },
		});
		expect(multi.matches[1].captures).toEqual({ ARGS: '"only"' });

		const tsx = await astGrep(root, { kind: "function_declaration", paths: ["view.tsx"] });
		expect(tsx.totalMatched).toBe(1);
		expect(tsx.matches[0].language).toBe("Tsx");

		const css = await astGrep(root, { kind: "rule_set", paths: ["style.css"] });
		expect(css.totalMatched).toBe(1);
		expect(css.matches[0].startLine).toBe(1);
		expect(css.matches[0].endLine).toBe(4);

		const html = await astGrep(root, { kind: "element", paths: ["index.html"] });
		expect(html.totalMatched).toBe(2);
		expect(html.matches[0].language).toBe("Html");
	});

	it("respects .gitignore in both plain directories and git repositories", async () => {
		const plain = await makeWorkspace({
			".gitignore": "ignored/\n*.gen.ts\n",
			"src/keep.ts": "console.log('keep');\n",
			"ignored/skip.ts": "console.log('skip');\n",
			"src/skip.gen.ts": "console.log('gen');\n",
		});
		const plainResult = await astGrep(plain.root, { pattern: "console.log($A)" });
		expect(plainResult.matches.map((m) => m.path)).toEqual(["src/keep.ts"]);

		const git = await makeWorkspace({
			".gitignore": "ignored/\n*.gen.ts\n",
			"src/keep.ts": "console.log('keep');\n",
			"ignored/skip.ts": "console.log('skip');\n",
			"src/skip.gen.ts": "console.log('gen');\n",
		});
		await execFileAsync("git", ["init"], { cwd: git.root });
		const gitResult = await astGrep(git.root, { pattern: "console.log($A)" });
		expect(gitResult.matches.map((m) => m.path)).toEqual(["src/keep.ts"]);
	});

	it("enforces limit and 50 KiB byte cap", async () => {
		const manyCalls = Array.from({ length: 8 }, (_, i) => `console.log(${i});`).join("\n");
		const bigBody = `console.log("${"x".repeat(20_000)}");\nconsole.log("${"y".repeat(20_000)}");\nconsole.log("${"z".repeat(20_000)}");\n`;
		const { root } = await makeWorkspace({
			"many.ts": manyCalls,
			"big.ts": bigBody,
		});

		const limited = await astGrep(root, { pattern: "console.log($A)", paths: ["many.ts"], limit: 3 });
		expect(limited.matches).toHaveLength(3);
		expect(limited.totalMatched).toBe(8);
		expect(limited.truncated).toBe(true);
		expect(limited.truncationReason).toBe("limit");

		const capped = await astGrep(root, { pattern: "console.log($A)", paths: ["big.ts"] });
		expect(capped.truncated).toBe(true);
		expect(capped.truncationReason).toBe("bytes");
		expect(Buffer.byteLength(JSON.stringify(capped.matches), "utf8")).toBeLessThanOrEqual(AST_MAX_RESULT_BYTES);
	});
});

describe("astEdit", () => {
	it("supports dryRun diff previews without touching disk", async () => {
		const { root, files, workspaceId } = await makeWorkspace({
			"src/a.ts": 'const msg = "日本語";\nconsole.log(msg, 1);\n',
		});

		const result = await astEdit(files, workspaceId, root, {
			ops: [{ pattern: "console.log($$$ARGS)", rewrite: "logger.info($$$ARGS)" }],
			paths: ["src/a.ts"],
			dryRun: true,
		});

		expect(result.dryRun).toBe(true);
		expect(result.applied).toBe(false);
		expect(result.filesChanged).toBe(1);
		expect(result.totalReplacements).toBe(1);
		expect(result.diffs[0].diff).toContain("-console.log(msg, 1);");
		expect(result.diffs[0].diff).toContain("+logger.info(msg, 1);");
		expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toBe('const msg = "日本語";\nconsole.log(msg, 1);\n');
	});

	it("applies ordered multi-op rewrites atomically across multiple files", async () => {
		const { root, files, workspaceId } = await makeWorkspace({
			"src/a.ts": 'const prefix = "あいう";\nfoo(1, 2);\noldFn(alpha);\n',
			"src/b.js": "foo(foo(3, 4), 5);\n",
			"src/c.css": ".btn {\n  color: red;\n}\n",
		});

		const result = await astEdit(files, workspaceId, root, {
			ops: [
				{ pattern: "foo($A, $B)", rewrite: "bar($B, $A)" },
				{ pattern: "oldFn($X)", rewrite: "newFn($X)" },
			],
			paths: ["src"],
		});

		expect(result.applied).toBe(true);
		expect(result.filesChanged).toBe(2);
		expect(result.totalReplacements).toBe(3);
		expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toBe(
			'const prefix = "あいう";\nbar(2, 1);\nnewFn(alpha);\n',
		);
		expect(await readFile(path.join(root, "src/b.js"), "utf8")).toBe("bar(5, foo(3, 4));\n");
		expect(await readFile(path.join(root, "src/c.css"), "utf8")).toBe(".btn {\n  color: red;\n}\n");
	});
});

describe("workspace confinement", () => {
	it("rejects path traversal, absolute paths, and escaping symlinks", async () => {
		const outside = await mkdtemp(path.join(os.tmpdir(), "hcode-ast-out-"));
		tempDirs.push(outside);
		await writeFile(path.join(outside, "secret.ts"), "console.log('secret');\n", "utf8");

		const { root, files, workspaceId } = await makeWorkspace({ "ok.ts": "console.log(1);\n" });
		await symlink(path.join(outside, "secret.ts"), path.join(root, "escape.ts"));

		await expect(astGrep(root, { pattern: "console.log($A)", paths: ["../secret.ts"] })).rejects.toThrow();
		await expect(
			astGrep(root, { pattern: "console.log($A)", paths: [path.join(outside, "secret.ts")] }),
		).rejects.toThrow();
		await expect(astGrep(root, { pattern: "console.log($A)", paths: ["escape.ts"] })).rejects.toThrow(
			"Symlink escapes",
		);

		await expect(
			astEdit(files, workspaceId, root, {
				ops: [{ pattern: "console.log($A)", rewrite: "log($A)" }],
				paths: ["escape.ts"],
			}),
		).rejects.toThrow("Symlink escapes");
	});
});

describe("Hashline multi-language AST block resolution", () => {
	it("resolves CSS and HTML blocks via resolveAstBlock and Hashline PUT N*:", async () => {
		const css = "/* Card styles */\n.card {\n  color: red;\n  padding: 8px;\n}\n.tail {\n  margin: 0;\n}\n";
		const html = '<div class="card">\n  <span>Hi</span>\n</div>\n';

		expect(resolveAstBlock("style.css", css.split("\n"), 1)).toEqual({ start: 1, end: 5 });
		expect(resolveAstBlock("style.css", css.split("\n"), 2)).toEqual({ start: 2, end: 5 });
		expect(resolveAstBlock("style.css", css.split("\n"), 3)).toBeUndefined();
		expect(resolveAstBlock("index.html", html.split("\n"), 1)).toEqual({ start: 1, end: 3 });
		expect(resolveAstBlock("index.html", html.split("\n"), 2)).toBeUndefined();
		expect(resolveAstBlock("script.py", ["def f():", "    pass"], 1)).toBeUndefined();

		expect(() => resolveBlock("style.css", css.split("\n"), 2)).toThrow("Block locator unsupported");
		expect(resolveBlock("style.css", css.split("\n"), 2, { resolveBlock: resolveAstBlock })).toEqual({
			start: 2,
			end: 5,
		});

		const { files, workspaceId } = await makeWorkspace({ "style.css": css, "index.html": html });
		const session = new HashlineSession(files, workspaceId, () => ({ resolveBlock: resolveAstBlock }));

		const partial = await session.read("style.css", 1, 2);
		await expect(
			session.edit(patch("style.css", partial.details.tag!, "PUT 2*:\n+.card {\n+  color: blue;\n+}")),
		).rejects.toThrow("Unread line");

		const fullCss = await session.read("style.css");
		await session.edit(
			patch("style.css", fullCss.details.tag!, "PUT 2*:\n+.card {\n+  color: blue;\n+}\nPUT >6*:\n+/* end */"),
		);
		expect((await files.read(workspaceId, "style.css")).bytes.toString()).toBe(
			"/* Card styles */\n.card {\n  color: blue;\n}\n.tail {\n  margin: 0;\n}\n/* end */\n",
		);

		const fullHtml = await session.read("index.html");
		await session.edit(
			patch("index.html", fullHtml.details.tag!, "PUT 1*:\n+<section>\n+  <p>Updated</p>\n+</section>"),
		);
		expect((await files.read(workspaceId, "index.html")).bytes.toString()).toBe(
			"<section>\n  <p>Updated</p>\n</section>\n",
		);
	});
});

describe("astToolsPlugin microkernel integration", () => {
	it("provides CORE_SERVICES.astBlockResolver and registers ast_grep/ast_edit tools", async () => {
		const { root, files, workspaceId } = await makeWorkspace({
			"style.css": ".box {\n  color: green;\n}\n",
			"code.ts": "console.log('hello');\n",
		});
		const builtins = new Map<string, BuiltinPluginSpec>([
			[
				AST_TOOLS_ID,
				defineBuiltinPlugin({
					id: AST_TOOLS_ID,
					hotReloadable: true,
					load: () => astToolsPlugin(files, files),
				}),
			],
			[
				HASHLINE_ID,
				defineBuiltinPlugin({
					id: HASHLINE_ID,
					hotReloadable: true,
					load: () => hashlinePlugin(files, files),
				}),
			],
		]);
		const runtime = await loadServerProfile(root, builtins);
		expect(runtime.services.get(CORE_SERVICES.astBlockResolver)).toBeDefined();

		const toolCtx = {
			isolated: false,
			sessionId: "s1",
			workspaceId,
			cwd: root,
		};
		const astTools = createAstTools(files, workspaceId, root);
		expect(astTools.map((t) => t.name)).toEqual(["ast_grep", "ast_edit"]);

		const registered = runtime.toolsForSession(toolCtx);
		expect(registered.map((t) => t.name)).toEqual(
			expect.arrayContaining(["ast_grep", "ast_edit", "read", "edit", "write"]),
		);

		const readTool = registered.find((t) => t.name === "read")!;
		const editTool = registered.find((t) => t.name === "edit")!;
		const readResult = await readTool.execute("r1", { path: "style.css" }, undefined, undefined, undefined as never);
		const tag = (readResult.details as { tag: string }).tag;
		await editTool.execute(
			"e1",
			{ input: patch("style.css", tag, "PUT 1*:\n+.box {\n+  color: black;\n+}") },
			undefined,
			undefined,
			undefined as never,
		);
		expect(await readFile(path.join(root, "style.css"), "utf8")).toBe(".box {\n  color: black;\n}\n");

		await runtime.togglePlugin(AST_TOOLS_ID, false);
		expect(runtime.services.get(CORE_SERVICES.astBlockResolver)).toBeUndefined();
		await runtime.close();
	});
});
