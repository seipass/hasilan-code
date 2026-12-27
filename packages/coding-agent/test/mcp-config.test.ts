import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMcpConfig } from "../src/extensions/mcp/config.ts";

describe("loadMcpConfig projectConfigDirNames", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function createDirs() {
		const root = mkdtempSync(join(tmpdir(), "pi-mcp-multidir-"));
		dirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".hasilan-code"), { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		return { agentDir, cwd };
	}

	it("gives earlier projectConfigDirNames precedence over later ones while merging distinct entries", () => {
		const { agentDir, cwd } = createDirs();
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { globalOnly: { command: "g-cmd" }, shared: { command: "g-shared" } } }),
		);
		writeFileSync(
			join(cwd, ".pi", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					piOnly: { command: "pi-cmd" },
					shared: { command: "pi-shared", exposure: "deferred" },
				},
			}),
		);
		writeFileSync(
			join(cwd, ".hasilan-code", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					hcodeOnly: { url: "https://example.com/mcp" },
					shared: { command: "hcode-shared", exposure: "direct" },
				},
			}),
		);

		const loaded = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			projectConfigDirNames: [".hasilan-code", ".pi"],
		});

		expect(loaded.errors).toEqual([]);
		expect(loaded.projectConfig).toBe(join(cwd, ".hasilan-code", "mcp.json"));
		const byName = new Map(loaded.servers.map((s) => [s.name, s]));
		expect(byName.get("globalOnly")?.scope).toBe("global");
		expect(byName.get("piOnly")?.source).toBe(join(cwd, ".pi", "mcp.json"));
		expect(byName.get("hcodeOnly")?.source).toBe(join(cwd, ".hasilan-code", "mcp.json"));
		expect(byName.get("shared")?.config).toEqual({ command: "hcode-shared", exposure: "direct" });
		expect(byName.get("shared")?.source).toBe(join(cwd, ".hasilan-code", "mcp.json"));
	});

	it("ignores all projectConfigDirNames when projectTrusted is false", () => {
		const { agentDir, cwd } = createDirs();
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { shared: { command: "g-shared" } } }));
		writeFileSync(
			join(cwd, ".hasilan-code", "mcp.json"),
			JSON.stringify({ mcpServers: { shared: { command: "hcode-shared" }, extra: { command: "x" } } }),
		);
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { piOnly: { command: "p" } } }));

		const loaded = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: false,
			projectConfigDirNames: [".hasilan-code", ".pi"],
		});

		expect(loaded.projectConfig).toBeUndefined();
		expect(loaded.servers.map((s) => [s.name, s.config])).toEqual([["shared", { command: "g-shared" }]]);
	});

	it("picks the first existing file for projectConfig, falling back to the first candidate", () => {
		const { agentDir, cwd } = createDirs();
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { piOnly: { command: "pi-cmd" } } }));

		const withPi = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			projectConfigDirNames: [".hasilan-code", ".pi"],
		});
		expect(withPi.projectConfig).toBe(join(cwd, ".pi", "mcp.json"));

		rmSync(join(cwd, ".pi", "mcp.json"));
		const withNeither = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			projectConfigDirNames: [".hasilan-code", ".pi"],
		});
		expect(withNeither.projectConfig).toBe(join(cwd, ".hasilan-code", "mcp.json"));
	});

	it("lets project overrides in .hasilan-code override global servers", () => {
		const { agentDir, cwd } = createDirs();
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { docs: { url: "https://docs.example.com/mcp" } } }),
		);
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { docs: { exposure: "deferred" } } }));
		writeFileSync(
			join(cwd, ".hasilan-code", "mcp.json"),
			JSON.stringify({ mcpServers: { docs: { enabled: false, exposure: "direct" } } }),
		);

		const loaded = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			projectConfigDirNames: [".hasilan-code", ".pi"],
		});
		expect(loaded.errors).toEqual([]);
		expect(loaded.servers).toHaveLength(1);
		expect(loaded.servers[0]?.override).toBe(join(cwd, ".hasilan-code", "mcp.json"));
		expect(loaded.servers[0]?.config).toEqual({
			url: "https://docs.example.com/mcp",
			enabled: false,
			exposure: "direct",
		});
	});
});
