#!/usr/bin/env node
/**
 * Benchmarks Standard (all built-in plugins) vs Minimal (zero built-ins + sample-application/sample-tool)
 * cold startup latency, first-API latency, and initial RSS memory footprint.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = resolve(dirname(SCRIPT_PATH), "..");

const ALL_BUILTIN_IDS = [
	"native-pi-runtime",
	"hashline",
	"shell-process",
	"browser-tools",
	"computer-tools",
	"jev-computer",
	"web-search",
	"mcp-tools",
	"mcp-server",
	"codemode-tools",
	"tool-search",
	"lsp-tools",
	"ast-tools",
	"team-tools",
	"action-plan",
	"pr-lifecycle",
	"session-split",
	"usage-analytics",
	"compaction",
	"auth-providers",
	"attachments",
	"model-providers",
	"theme-default",
	"hyakki",
	"goal",
	"plugin-manager",
	"plugin-creator",
	"workspace-ui",
	"runtime-context",
	"session-storage",
	"session-search",
	"session-import",
	"session-archive",
	"storage-usage",
	"workspace-files",
	"terminal",
	"git-review",
	"text-transform",
	"browser-adjustments",
	"workspace-router",
	"github-dashboard",
	"account-usage",
	"canvas",
	"external-agents",
	"work-overview",
	"plan-execution",
	"layout-switcher",
	"multi-session-tray",
	"updates",
	"ttsr",
	"session-checkpoints",
	"python-kernel",
	"memory",
	"session-todo",
	"sandbox",
	"telemetry",
	"workspace-policy",
	"remote-access-ui",
	"freehand",
	"sudo-askpass",
];

async function runSingleMeasurement(mode) {
	const agentDir = mkdtempSync(join(tmpdir(), `hcode-bench-${mode}-agent-`));
	const workspaceDir = mkdtempSync(join(tmpdir(), `hcode-bench-${mode}-ws-`));
	try {
		if (mode === "minimal") {
			writeFileSync(
				join(agentDir, "plugins.json"),
				JSON.stringify({
					...Object.fromEntries(ALL_BUILTIN_IDS.map((id) => [id, false])),
					"sample-application": resolve(PACKAGE_ROOT, "examples/plugins/sample-application/plugin.mjs"),
					"sample-tool": resolve(PACKAGE_ROOT, "examples/plugins/sample-tool/plugin.cjs"),
				}),
			);
		}
		process.env.HASILAN_CODE_AGENT_DIR = agentDir;
		const t0 = performance.now();
		const { startHarness } = await import("../src/server/main.ts");
		const harness = await startHarness({
			cwd: workspaceDir,
			port: 0,
			noOpen: true,
			help: false,
			lan: false,
			development: false,
		});
		const startupMs = performance.now() - t0;

		const loginRes = await fetch(harness.launch.launchUrl, { redirect: "manual" });
		const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";", 1)[0];

		const apiStart = performance.now();
		const [profileRes, wsRes] = await Promise.all([
			fetch(new URL("/api/plugin-profile", harness.launch.url), { headers: { Cookie: cookie } }),
			fetch(new URL("/api/workspaces", harness.launch.url), { headers: { Cookie: cookie } }),
		]);
		const profile = await profileRes.json();
		await wsRes.json();
		const firstApiMs = performance.now() - apiStart;
		const rssMb = process.memoryUsage().rss / (1024 * 1024);

		await harness.shutdown();
		process.stdout.write(
			`${JSON.stringify({
				mode,
				activePlugins: profile.activeIds.length,
				startupMs,
				firstApiMs,
				rssMb,
			})}\n`,
		);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(workspaceDir, { recursive: true, force: true });
	}
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

if (process.argv.includes("--measure")) {
	const mode = process.argv[process.argv.indexOf("--measure") + 1] ?? "standard";
	await runSingleMeasurement(mode);
	process.exit(0);
}

const runs = Number(process.env.BENCH_RUNS ?? 3);
const results = { standard: [], minimal: [] };

for (const mode of ["standard", "minimal"]) {
	for (let i = 0; i < runs; i++) {
		const raw = execFileSync(process.execPath, [SCRIPT_PATH, "--measure", mode], {
			cwd: PACKAGE_ROOT,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		})
			.trim()
			.split("\n")
			.at(-1);
		results[mode].push(JSON.parse(raw));
	}
}

const summarize = (entries) => ({
	activePlugins: entries[0].activePlugins,
	startupMs: median(entries.map((e) => e.startupMs)),
	firstApiMs: median(entries.map((e) => e.firstApiMs)),
	rssMb: median(entries.map((e) => e.rssMb)),
});

const std = summarize(results.standard);
const min = summarize(results.minimal);

console.log(`Benchmark (${runs} cold child-process runs each, median values):\n`);
console.log("| Profile | Active Plugins | Cold Startup (ms) | First API (ms) | RSS (MB) |");
console.log("| --- | ---: | ---: | ---: | ---: |");
console.log(
	`| Standard | ${std.activePlugins} | ${std.startupMs.toFixed(1)} | ${std.firstApiMs.toFixed(1)} | ${std.rssMb.toFixed(1)} |`,
);
console.log(
	`| Minimal (zero built-ins + 2 samples) | ${min.activePlugins} | ${min.startupMs.toFixed(1)} | ${min.firstApiMs.toFixed(1)} | ${min.rssMb.toFixed(1)} |`,
);
