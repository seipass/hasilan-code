#!/usr/bin/env node
/**
 * Verifies that every source file under packages/web-harness/src and apps/desktop/src
 * is reachable via static/dynamic imports or worker URLs from package entry points,
 * scripts, or tests.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".css"]);

const SPECIFIER_PATTERNS = [
	/\bfrom\s*["'](\.[^"']+)["']/g,
	/\bimport\s+["'](\.[^"']+)["']/g,
	/\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
	/\bimport\.meta\.glob[\s\S]{0,180}?\(\s*["'](\.[^"']+)["']/g,
	/@import\s+(?:url\(\s*)?["'](\.[^"']+)["']/g,
	/\bnew\s+URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g,
	/\b(?:importBuiltinPluginModule|lazyFactory)[\s\S]{0,180}?\(\s*["']([^"']+)["']/g,
	/["'](\.\/[^"']+\.(?:ts|tsx))["']/g,
];

function walk(dir, out = []) {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else if (SOURCE_EXTENSIONS.has(extname(entry.name))) out.push(full);
	}
	return out;
}

function resolveRelative(fromFile, rawSpec, pkgRoot) {
	const spec = rawSpec.startsWith(".") ? rawSpec : `./${rawSpec}`;
	const candidates = [resolve(dirname(fromFile), spec)];
	if (spec.startsWith("./src/")) candidates.push(resolve(pkgRoot, spec));
	for (const base of candidates) {
		if (existsSync(base) && statSync(base).isFile()) return base;
		if (spec.endsWith(".js") || spec.endsWith(".mjs") || spec.endsWith(".cjs")) {
			for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
				const candidate = base.replace(/\.(?:m|c)?js$/, ext);
				if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
			}
		}
		for (const ext of [".ts", ".tsx", ".mts", ".js", ".mjs", ".css"]) {
			const candidate = `${base}${ext}`;
			if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
		}
		for (const indexName of ["index.ts", "index.tsx", "index.js", "index.mjs"]) {
			const candidate = join(base, indexName);
			if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
		}
	}
	return undefined;
}

function checkPackage({ name, pkgRoot, srcDir, entryFiles, scanRoots }) {
	const allSrcFiles = new Set(walk(srcDir));
	const visited = new Set();
	const queue = [];

	const enqueue = (file) => {
		if (!existsSync(file) || visited.has(file)) return;
		visited.add(file);
		queue.push(file);
	};

	for (const entry of entryFiles) enqueue(entry);
	for (const root of scanRoots) {
		for (const file of walk(root)) enqueue(file);
	}

	while (queue.length > 0) {
		const file = queue.pop();
		const text = readFileSync(file, "utf8");
		for (const pattern of SPECIFIER_PATTERNS) {
			pattern.lastIndex = 0;
			for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
				const spec = match[1];
				if (!spec) continue;
				const target = resolveRelative(file, spec, pkgRoot);
				if (target) enqueue(target);
			}
		}
	}

	const orphans = [...allSrcFiles]
		.filter((file) => !visited.has(file) && !file.endsWith(".d.ts"))
		.map((file) => relative(ROOT, file))
		.sort();

	return { name, total: allSrcFiles.size, orphans };
}

const checks = [
	checkPackage({
		name: "packages/web-harness",
		pkgRoot: join(ROOT, "packages/web-harness"),
		srcDir: join(ROOT, "packages/web-harness/src"),
		entryFiles: [
			join(ROOT, "packages/web-harness/src/server/main.ts"),
			join(ROOT, "packages/web-harness/src/server/desktop-host.ts"),
			join(ROOT, "packages/web-harness/src/client/main.tsx"),
			join(ROOT, "packages/web-harness/src/sdk/server.ts"),
			join(ROOT, "packages/web-harness/src/sdk/client.ts"),
		],
		scanRoots: [
			join(ROOT, "packages/web-harness/bin"),
			join(ROOT, "packages/web-harness/scripts"),
			join(ROOT, "packages/web-harness/test"),
		],
	}),
	checkPackage({
		name: "apps/desktop",
		pkgRoot: join(ROOT, "apps/desktop"),
		srcDir: join(ROOT, "apps/desktop/src"),
		entryFiles: [
			join(ROOT, "apps/desktop/src/main.ts"),
			join(ROOT, "apps/desktop/src/preload.ts"),
			join(ROOT, "apps/desktop/src/browser-preload.ts"),
		],
		scanRoots: [join(ROOT, "apps/desktop/scripts"), join(ROOT, "apps/desktop/test")],
	}),
];

let failed = false;
for (const result of checks) {
	if (result.orphans.length > 0) {
		failed = true;
		console.error(`Orphaned source files in ${result.name} (${result.orphans.length}):`);
		for (const file of result.orphans) console.error(`  - ${file}`);
	} else {
		console.log(`${result.name}: all ${result.total} source files are reachable.`);
	}
}

if (failed) process.exit(1);
