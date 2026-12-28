import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PythonKernelManager, type PythonToolExecutor } from "../src/server/tools/python-worker.ts";

let pythonAvailable = false;
try {
	execFileSync("python3", ["--version"], { stdio: "ignore", timeout: 3000 });
	pythonAvailable = true;
} catch {
	pythonAvailable = false;
}

describe.skipIf(!pythonAvailable)("PythonKernelManager", () => {
	let cwd: string;
	let manager: PythonKernelManager;

	beforeEach(async () => {
		cwd = await mkdtemp(join(tmpdir(), "hcode-py-kernel-"));
		manager = new PythonKernelManager();
	});

	afterEach(async () => {
		await manager.close();
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});

	it("persists variables across calls, isolates sessions, and supports reset", async () => {
		const r1 = await manager.execute("s1", cwd, { code: "x = 40\ny = 2\nprint('set')\nx + y" });
		expect(r1.ok).toBe(true);
		expect(r1.stdout).toContain("set");
		expect(r1.result).toBe("42");

		const r2 = await manager.execute("s1", cwd, { code: "x + 100" });
		expect(r2.ok).toBe(true);
		expect(r2.result).toBe("140");

		// Separate session must not see s1 state
		const other = await manager.execute("s2", cwd, { code: "x" });
		expect(other.ok).toBe(false);
		expect(other.error).toContain("NameError");

		// Reset clears s1 namespace
		const reset = await manager.execute("s1", cwd, { code: "x", reset: true });
		expect(reset.ok).toBe(false);
		expect(reset.error).toContain("NameError");
	});

	it("routes synchronous tools.<name>(...) callbacks through executeTool", async () => {
		const executeTool = vi.fn<PythonToolExecutor>(async (name, args) => {
			if (name === "add") {
				const { a, b } = args as { a: number; b: number };
				return {
					isError: false,
					result: { content: [{ type: "text", text: JSON.stringify({ sum: a + b }) }] },
				};
			}
			return {
				isError: true,
				result: { content: [{ type: "text", text: `Blocked tool: ${name}` }] },
			};
		});

		const res = await manager.execute(
			"s1",
			cwd,
			{ code: "r = tools.add(a=19, b=23)\nprint(r['sum'])\nr['sum']" },
			{ executeTool },
		);
		expect(res.ok).toBe(true);
		expect(res.stdout.trim()).toBe("42");
		expect(res.result).toBe("42");
		expect(executeTool).toHaveBeenCalledOnce();
		expect(executeTool).toHaveBeenCalledWith("add", { a: 19, b: 23 }, expect.any(Object));

		// Blocked / error tool propagates as Python exception
		const blocked = await manager.execute("s1", cwd, { code: "tools.forbidden(x=1)" }, { executeTool });
		expect(blocked.ok).toBe(false);
		expect(blocked.error).toContain("Blocked tool: forbidden");
	});

	it("terminates kernel on timeout and recovers on next call", async () => {
		const timedOut = await manager.execute("s1", cwd, {
			code: "import time\nx = 99\ntime.sleep(10)",
			timeoutMs: 300,
		});
		expect(timedOut.ok).toBe(false);
		expect(timedOut.timedOut).toBe(true);

		// Kernel should respawn cleanly without stale state
		const recovered = await manager.execute("s1", cwd, { code: "21 * 2" });
		expect(recovered.ok).toBe(true);
		expect(recovered.result).toBe("42");
	});

	it("reports availability via checkAvailability and cleans up closed sessions", async () => {
		const status = await manager.checkAvailability();
		expect(status.ready).toBe(true);

		await manager.execute("s1", cwd, { code: "secret = 123" });
		await manager.closeSession("s1");
		const afterClose = await manager.execute("s1", cwd, { code: "secret" });
		expect(afterClose.ok).toBe(false);
		expect(afterClose.error).toContain("NameError");
	});

	it("does not leak host process.env secrets into os.environ", async () => {
		const secretKey = "HCODE_TEST_HOST_SECRET_KEY";
		vi.stubEnv(secretKey, "super-secret-value-123");
		try {
			const res = await manager.execute("s-env", cwd, {
				code: `import os\nrepr(os.environ.get("${secretKey}"))`,
			});
			expect(res.ok).toBe(true);
			expect(res.result).toBe("'None'");
			expect(res.stdout).not.toContain("super-secret-value-123");
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
