/**
 * Zero-dependency Node CLI source injected as `<agentDir>/freehand/bin/fh`.
 * Talks exclusively to the per-session authenticated loopback IPC bridge.
 */
export const FREEHAND_CLI_SOURCE = `#!/usr/bin/env node
"use strict";

const http = require("node:http");

const HELP_TEXT = [
	"fh - Freehand harness control CLI",
	"",
	"Usage:",
	"  fh goal get",
	"  fh goal start <objective>",
	"  fh goal complete <reason>",
	"  fh goal block <reason>",
	"  fh goal pause",
	"  fh goal drop",
	"",
	"  fh agent spawn --name <n> --role <r> --task <t> [--model p/id]",
	"  fh agent list",
	"  fh agent wait <id...> [--any] [--timeout <s>]",
	"  fh agent result <id>",
	"  fh agent send <id> <message>",
	"  fh agent cancel <id>",
	"",
	"  fh context info",
	"      Show the transcript file, its entry count, the valid index range, and the heaviest entries.",
	"  fh context prune --keep-last <N>",
	"      Replace the content of every toolResult entry except the last N entries with a [pruned: ...] stub.",
	"      <N> counts entries (not turns) from the end of the transcript file.",
	"  fh context drop <from>..<to> [--summary <text>]",
	"      Remove entries <from>..<to> (inclusive, indexes from 'fh context info'), optionally replacing",
	"      the range with a single summary user entry. Edits apply on the next turn.",
	"  fh context reset",
	"      Restore the original session history, discarding every transcript edit.",
	"",
	"  fh workspace list",
	"  fh workspace use <path>",
	"      List workspaces / switch the working directory used by following bash calls.",
	"",
	"  fh view <path>",
	"      Attach an image file from disk (png/jpeg/gif/webp, max 10 MB) to the next request so you can see it.",
	"",
	"  fh help",
].join("\\n");

const USAGE = {
	goal: [
		"Usage:",
		"  fh goal get",
		"  fh goal start <objective>",
		"  fh goal complete <reason>",
		"  fh goal block <reason>",
		"  fh goal pause",
		"  fh goal drop",
	].join("\\n"),
	agent: [
		"Usage:",
		"  fh agent spawn --name <n> --role <r> --task <t> [--model p/id]",
		"  fh agent list",
		"  fh agent wait <id...> [--any] [--timeout <s>]",
		"  fh agent result <id>",
		"  fh agent send <id> <message>",
		"  fh agent cancel <id>",
	].join("\\n"),
	context: [
		"Usage:",
		"  fh context info",
		"  fh context prune --keep-last <N>",
		"  fh context drop <from>..<to> [--summary <text>]",
		"  fh context reset",
	].join("\\n"),
	workspace: ["Usage:", "  fh workspace list", "  fh workspace use <path>"].join("\\n"),
	view: ["Usage:", "  fh view <path>"].join("\\n"),
};

const IS_CHILD = process.env.HCODE_FREEHAND_CHILD === "1";

function helpText() {
	return HELP_TEXT.split("\\n")
		.filter((line) => !IS_CHILD || !line.startsWith("  fh goal"))
		.join("\\n");
}

function fail(message, code = 1) {
	process.stderr.write(message + "\\n");
	process.exit(code);
}

function callBridge(route, payload) {
	const baseUrl = process.env.HCODE_FREEHAND_URL;
	let token = process.env.HCODE_FREEHAND_TOKEN;
	const tokenFile = process.env.HCODE_FREEHAND_TOKEN_FILE;
	if (!token && tokenFile) {
		try {
			token = require("node:fs").readFileSync(tokenFile, "utf8").trim();
		} catch (error) {
			return Promise.reject(new Error("Failed to read HCODE_FREEHAND_TOKEN_FILE: " + error.message));
		}
	}
	if (!baseUrl || !token) {
		return Promise.reject(new Error("Missing HCODE_FREEHAND_URL or Freehand bridge credentials"));
	}
	let parsed;
	try {
		parsed = new URL(route, baseUrl);
	} catch (error) {
		return Promise.reject(new Error("Invalid HCODE_FREEHAND_URL: " + error.message));
	}
	const body = JSON.stringify(payload);
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				hostname: parsed.hostname,
				port: parsed.port,
				path: parsed.pathname + parsed.search,
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": Buffer.byteLength(body),
					authorization: "Bearer " + token,
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					let data;
					try {
						data = raw ? JSON.parse(raw) : null;
					} catch {
						data = { error: raw || ("HTTP " + res.statusCode) };
					}
					if ((res.statusCode || 500) >= 400) {
						const msg = (data && typeof data.error === "string") ? data.error : ("HTTP " + res.statusCode);
						reject(new Error(msg));
						return;
					}
					resolve(data);
				});
			},
		);
		req.on("error", reject);
		req.write(body);
		req.end();
	});
}

function takeFlagValue(args, idx, flag) {
	if (idx + 1 >= args.length) {
		fail("Missing value for " + flag, 2);
	}
	return args[idx + 1];
}

function parseSpawnArgs(args) {
	const out = { op: "spawn" };
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--name") {
			out.name = takeFlagValue(args, i, arg);
			i++;
		} else if (arg === "--role") {
			out.role = takeFlagValue(args, i, arg);
			i++;
		} else if (arg === "--task") {
			out.task = takeFlagValue(args, i, arg);
			i++;
		} else if (arg === "--responsibility") {
			out.responsibility = takeFlagValue(args, i, arg);
			i++;
		} else if (arg === "--model") {
			out.model = takeFlagValue(args, i, arg);
			i++;
		} else {
			fail("Unknown flag for agent spawn: " + arg, 2);
		}
	}
	if (!out.name || !out.role || !out.task) {
		fail("Usage: fh agent spawn --name <n> --role <r> --task <t> [--model p/id]", 2);
	}
	return out;
}

function parseWaitArgs(args) {
	const agentIds = [];
	let mode = "all";
	let timeoutSeconds;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--any") {
			mode = "any";
		} else if (arg === "--all") {
			mode = "all";
		} else if (arg === "--timeout") {
			const val = Number(takeFlagValue(args, i, arg));
			if (!Number.isFinite(val) || val < 0) {
				fail("Invalid --timeout value", 2);
			}
			timeoutSeconds = val;
			i++;
		} else if (arg.startsWith("--")) {
			fail("Unknown flag for agent wait: " + arg, 2);
		} else {
			agentIds.push(arg);
		}
	}
	if (agentIds.length === 0) {
		fail("Usage: fh agent wait <id...> [--any] [--timeout <s>]", 2);
	}
	const payload = { op: "wait", agentIds, mode };
	if (timeoutSeconds !== undefined) {
		payload.timeoutMs = Math.min(300000, Math.round(timeoutSeconds * 1000));
	}
	return payload;
}

function parsePruneArgs(args) {
	let keepLast;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--keep-last") {
			const val = Number(takeFlagValue(args, i, arg));
			if (!Number.isInteger(val) || val < 0) {
				fail("--keep-last must be a non-negative integer", 2);
			}
			keepLast = val;
			i++;
		} else {
			fail("Unknown flag for context prune: " + arg, 2);
		}
	}
	if (keepLast === undefined) {
		fail("Usage: fh context prune --keep-last <N>", 2);
	}
	return { op: "prune", keepLast };
}

function parseDropArgs(args) {
	if (args.length === 0) {
		fail("Usage: fh context drop <from>..<to> [--summary <text>]", 2);
	}
	const rangeArg = args[0];
	const match = /^(\\d+)\\.\\.(\\d+)$/.exec(rangeArg);
	if (!match) {
		fail("Invalid range: expected <from>..<to> (e.g. 2..5)", 2);
	}
	const from = Number(match[1]);
	const to = Number(match[2]);
	let summary;
	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--summary") {
			summary = takeFlagValue(args, i, arg);
			i++;
		} else {
			fail("Unknown flag for context drop: " + arg, 2);
		}
	}
	const payload = { op: "drop", from, to };
	if (summary !== undefined) payload.summary = summary;
	return payload;
}

async function main() {
	const argv = process.argv.slice(2);
	const group = argv[0];
	const sub = argv[1];
	const rest = argv.slice(2);

	if (!group || group === "help" || group === "--help" || group === "-h") {
		process.stdout.write(helpText() + "\\n");
		return;
	}

	let result;
	if (group === "goal") {
		if (IS_CHILD) fail("fh goal is only available on the root session.", 2);
		if (sub === "get") {
			result = await callBridge("/goal", { op: "get" });
		} else if (sub === "start") {
			const objective = rest.join(" ").trim();
			if (!objective) fail("Usage: fh goal start <objective>", 2);
			result = await callBridge("/goal", { op: "start", objective });
		} else if (sub === "complete") {
			const reason = rest.join(" ").trim();
			if (!reason) fail("Usage: fh goal complete <reason>", 2);
			result = await callBridge("/goal", { op: "complete", reason });
		} else if (sub === "block") {
			const reason = rest.join(" ").trim();
			if (!reason) fail("Usage: fh goal block <reason>", 2);
			result = await callBridge("/goal", { op: "block", reason });
		} else if (sub === "pause") {
			result = await callBridge("/goal", { op: "pause" });
		} else if (sub === "drop") {
			result = await callBridge("/goal", { op: "drop" });
		} else {
			fail((sub ? "Unknown goal subcommand: " + sub : "Missing goal subcommand") + "\\n" + USAGE.goal, 2);
		}
	} else if (group === "agent") {
		if (sub === "spawn") {
			result = await callBridge("/agent", parseSpawnArgs(rest));
		} else if (sub === "list") {
			result = await callBridge("/agent", { op: "list" });
		} else if (sub === "wait") {
			result = await callBridge("/agent", parseWaitArgs(rest));
		} else if (sub === "result") {
			const agentId = rest[0];
			if (!agentId) fail("Usage: fh agent result <id>", 2);
			result = await callBridge("/agent", { op: "result", agentId });
		} else if (sub === "send") {
			const agentId = rest[0];
			const message = rest.slice(1).join(" ").trim();
			if (!agentId || !message) fail("Usage: fh agent send <id> <message>", 2);
			result = await callBridge("/agent", { op: "send", agentId, message });
		} else if (sub === "cancel") {
			const agentId = rest[0];
			if (!agentId) fail("Usage: fh agent cancel <id>", 2);
			result = await callBridge("/agent", { op: "cancel", agentId });
		} else {
			fail((sub ? "Unknown agent subcommand: " + sub : "Missing agent subcommand") + "\\n" + USAGE.agent, 2);
		}
	} else if (group === "context") {
		if (sub === "info") {
			result = await callBridge("/context", { op: "info" });
		} else if (sub === "prune") {
			result = await callBridge("/context", parsePruneArgs(rest));
		} else if (sub === "drop") {
			result = await callBridge("/context", parseDropArgs(rest));
		} else if (sub === "reset") {
			result = await callBridge("/context", { op: "reset" });
		} else {
			fail((sub ? "Unknown context subcommand: " + sub : "Missing context subcommand") + "\\n" + USAGE.context, 2);
		}
	} else if (group === "view") {
		const target = argv.slice(1).join(" ").trim();
		if (!target) fail(USAGE.view, 2);
		result = await callBridge("/view", { op: "view", path: target });
	} else if (group === "workspace") {
		if (sub === "list") {
			result = await callBridge("/workspace", { op: "list" });
		} else if (sub === "use") {
			const target = rest.join(" ").trim();
			if (!target) fail(USAGE.workspace, 2);
			result = await callBridge("/workspace", { op: "use", path: target });
		} else {
			fail((sub ? "Unknown workspace subcommand: " + sub : "Missing workspace subcommand") + "\\n" + USAGE.workspace, 2);
		}
	} else {
		fail("Unknown command group: " + group + ". Run 'fh help' for usage.", 2);
	}

	process.stdout.write(JSON.stringify(result, null, 2) + "\\n");
}

main().catch((error) => {
	fail(error instanceof Error ? error.message : String(error), 1);
});
`;
