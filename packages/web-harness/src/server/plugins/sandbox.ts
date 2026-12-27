import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { PluginConfigValidationError } from "./config-store.ts";
import {
	CORE_SERVICES,
	type CommandSandboxMode,
	type CommandSandboxService,
	type EnvironmentStatusItem,
} from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const SANDBOX_META = {
	label: "OS コマンドサンドボックス",
	description: "シェルコマンド実行を OS レベルのサンドボックスで制限します。",
	category: "tools",
} as const;

export const commandSandboxConfigSchema = Type.Object(
	{
		mode: Type.Union([Type.Literal("off"), Type.Literal("workspace-write"), Type.Literal("read-only")]),
	},
	{ additionalProperties: false },
);

export interface CommandSandboxConfig {
	mode: CommandSandboxMode;
}

const DEFAULT_DENY_READ = ["~/.ssh", "~/.aws", "~/.gnupg"] as const;
const DEFAULT_DENY_WRITE = [".env", ".env.*", "*.pem", "*.key"] as const;

type SandboxPlatform = "macos" | "linux" | "windows" | "unknown";

export interface SandboxRuntimeAdapter {
	getPlatform(): SandboxPlatform;
	isSupportedPlatform(platform: SandboxPlatform): boolean;
	checkDependencies(): boolean;
	hasBinary?(name: string): boolean;
	initialize(config: SandboxRuntimeConfig): Promise<void>;
	wrapWithSandbox(command: string, binShell?: string, customConfig?: Partial<SandboxRuntimeConfig>): Promise<string>;
	reset(): Promise<void>;
}

export interface SandboxPluginOptions {
	runtime?: SandboxRuntimeAdapter;
}

function toSandboxPlatform(platform: NodeJS.Platform): SandboxPlatform {
	if (platform === "darwin") return "macos";
	if (platform === "linux") return "linux";
	if (platform === "win32") return "windows";
	return "unknown";
}

function hasBinaryInPath(name: string): boolean {
	try {
		const result = spawnSync("which", [name], { stdio: "ignore", timeout: 1000 });
		return result.status === 0;
	} catch {
		return false;
	}
}

function createDefaultSandboxRuntimeAdapter(): SandboxRuntimeAdapter {
	return {
		getPlatform: () => toSandboxPlatform(process.platform),
		isSupportedPlatform: (platform) => SandboxManager.isSupportedPlatform(platform),
		checkDependencies: () => SandboxManager.checkDependencies(),
		hasBinary: hasBinaryInPath,
		initialize: (config) => SandboxManager.initialize(config),
		wrapWithSandbox: (command, binShell, customConfig) =>
			SandboxManager.wrapWithSandbox(command, binShell, customConfig),
		reset: () => SandboxManager.reset(),
	};
}

function normalizeSandboxMode(value: unknown): CommandSandboxMode {
	if (value === "workspace-write" || value === "read-only" || value === "off") {
		return value;
	}
	return "off";
}

export function buildSandboxRuntimeConfig(cwd: string, mode: Exclude<CommandSandboxMode, "off">): SandboxRuntimeConfig {
	return {
		network: {
			allowedDomains: [],
			deniedDomains: [],
		},
		filesystem: {
			denyRead: [...DEFAULT_DENY_READ],
			allowWrite: mode === "workspace-write" ? [cwd, tmpdir()] : [],
			denyWrite: [...DEFAULT_DENY_WRITE],
		},
	};
}

export function detectSandboxEnvironmentStatus(
	runtime: SandboxRuntimeAdapter = createDefaultSandboxRuntimeAdapter(),
): EnvironmentStatusItem {
	const platform = runtime.getPlatform();
	if (!runtime.isSupportedPlatform(platform)) {
		return {
			ready: false,
			error: `現在のプラットフォーム (${platform}) は OS コマンドサンドボックスに対応していません。`,
			setup: ["Linux (bubblewrap / socat / ripgrep) または macOS (sandbox-exec / ripgrep) で利用できます。"],
		};
	}
	if (runtime.checkDependencies()) {
		return { ready: true };
	}
	if (platform === "linux") {
		const required = ["bwrap", "socat", "rg"] as const;
		const missing = runtime.hasBinary ? required.filter((bin) => !runtime.hasBinary!(bin)) : [...required];
		const label = missing.length > 0 ? missing.join(", ") : "bwrap, socat, rg";
		return {
			ready: false,
			error: `Linux サンドボックスの依存コマンドが不足しています: ${label}`,
			setup: [
				"Ubuntu / Debian: sudo apt install bubblewrap socat ripgrep",
				"Arch Linux: sudo pacman -S bubblewrap socat ripgrep",
				"Fedora: sudo dnf install bubblewrap socat ripgrep",
			],
		};
	}
	return {
		ready: false,
		error: "macOS サンドボックスの依存コマンドが不足しています: ripgrep (rg)",
		setup: ["Homebrew: brew install ripgrep"],
	};
}

export function sandboxPlugin(options?: SandboxPluginOptions): ServerPlugin {
	const runtime = options?.runtime ?? createDefaultSandboxRuntimeAdapter();
	return defineServerPlugin({
		apiVersion: 2,
		meta: SANDBOX_META,
		hotReloadable: true,
		activate(ctx) {
			let mode: CommandSandboxMode = normalizeSandboxMode(ctx.config.getSync<CommandSandboxConfig>()?.mode);
			let initPromise: Promise<void> | undefined;
			let initialized = false;

			const ensureInitialized = async (config: SandboxRuntimeConfig): Promise<void> => {
				if (initialized) return;
				if (!initPromise) {
					initPromise = runtime
						.initialize(config)
						.then(() => {
							initialized = true;
						})
						.catch((error) => {
							initPromise = undefined;
							initialized = false;
							throw error;
						});
				}
				await initPromise;
			};

			const resetRuntime = async (): Promise<void> => {
				if (!initialized && !initPromise) return;
				initPromise = undefined;
				initialized = false;
				try {
					await runtime.reset();
				} catch {
					// Ignore shutdown/reset errors during disable or config change.
				}
			};

			const service: CommandSandboxService = {
				getMode: () => mode,
				async wrapCommand(command, wrapOptions) {
					const effectiveMode = wrapOptions.mode ?? mode;
					if (effectiveMode === "off") return command;

					const status = detectSandboxEnvironmentStatus(runtime);
					if (!status.ready) {
						const hint = status.setup?.[0] ? ` (${status.setup[0]})` : "";
						throw new Error(
							`OS コマンドサンドボックス (${effectiveMode}) を利用できません: ${status.error ?? "依存関係が不足しています。"}${hint}`,
						);
					}

					const config = buildSandboxRuntimeConfig(wrapOptions.cwd, effectiveMode);
					await ensureInitialized(config);
					return runtime.wrapWithSandbox(command, undefined, config);
				},
			};

			ctx.provideService(CORE_SERVICES.commandSandbox, service);

			ctx.onServiceAvailable(CORE_SERVICES.environmentStatus, (envStatus) =>
				envStatus.register("sandbox", async () => detectSandboxEnvironmentStatus(runtime)),
			);

			ctx.registerConfigHandler({
				validate(next) {
					if (!Check(commandSandboxConfigSchema, next)) {
						throw new PluginConfigValidationError(
							'サンドボックス設定が正しくありません。mode は "off" | "workspace-write" | "read-only" のいずれかを指定してください。',
						);
					}
					return { mode: next.mode };
				},
				transformGet(stored) {
					return { mode: normalizeSandboxMode(stored?.mode) };
				},
				async onChange(next) {
					const nextMode = normalizeSandboxMode(next.mode);
					mode = nextMode;
					if (nextMode === "off") {
						await resetRuntime();
					}
				},
			});

			ctx.scope.onDispose(() => resetRuntime());
		},
	});
}
