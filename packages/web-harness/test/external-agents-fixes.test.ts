import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonRpcStdioTransport } from "../src/server/external-agents/jsonrpc-stdio.ts";
import { ExternalAgentsService, ExternalAgentsValidationError } from "../src/server/external-agents/store.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe("external-agents regression fixes", () => {
	it("ExternalAgentsService.open tolerates corrupt JSON without overwriting it and blocks writes", async () => {
		const agentDir = await makeTempDir("hcode-corrupt-ext-");
		const cfgDir = join(agentDir, "web-harness");
		const cfgPath = join(cfgDir, "external-agents.json");
		await mkdir(cfgDir, { recursive: true });
		await writeFile(cfgPath, "{ not valid json", "utf8");

		const service = await ExternalAgentsService.open(agentDir);
		expect(service.getLoadError()).toContain("external-agents.json");
		expect(service.getConfig().acp).toEqual([]);
		expect(await readFile(cfgPath, "utf8")).toBe("{ not valid json");

		await expect(service.updateCodex({ enabled: true })).rejects.toBeInstanceOf(ExternalAgentsValidationError);
		expect(await readFile(cfgPath, "utf8")).toBe("{ not valid json");
	});

	it("JsonRpcStdioTransport truncates oversized stderr lines without unbounded growth", async () => {
		const dir = await makeTempDir("hcode-jrpc-stderr-");
		const script = join(dir, "spam-stderr.mjs");
		await writeFile(
			script,
			`process.stderr.write("x".repeat(200_000) + "\\n");
process.stdin.resume();`,
			"utf8",
		);
		const transport = new JsonRpcStdioTransport({
			command: process.execPath,
			args: [script],
			cwd: dir,
		});
		try {
			await new Promise((r) => setTimeout(r, 200));
			const tail = transport.getStderrTail();
			expect(tail.length).toBeLessThan(80_000);
			expect(tail).toContain("[truncated]");
		} finally {
			transport.dispose();
		}
	});
});
