import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isNewerVersion } from "../shared/updates.ts";
import { fetchLatestRelease } from "./updates.ts";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export interface UpdateCliOptions {
	checkOnly: boolean;
	version?: string;
	force: boolean;
	setup: boolean;
	buildPty: boolean;
	help: boolean;
}

export const UPDATE_HELP = `Hasilan Code Update

Usage: hasilan-code update [--check] [--version <X.Y.Z>] [--force] [--setup] [--build-pty]

  --check      Check for updates without installing
  --version    Install a specific Hasilan Code version
  --force      Reinstall even if already on the latest version
  --setup      Run hasilan-code setup after updating
  --build-pty  Run hasilan-code setup --build-pty after updating (Linux terminals)
  --help       Show this help
`;

export function parseUpdateArgs(argv: string[]): UpdateCliOptions {
	const options: UpdateCliOptions = {
		checkOnly: false,
		force: false,
		setup: false,
		buildPty: false,
		help: false,
	};
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === "--check") {
			options.checkOnly = true;
			continue;
		}
		if (argument === "--force") {
			options.force = true;
			continue;
		}
		if (argument === "--setup") {
			options.setup = true;
			continue;
		}
		if (argument === "--build-pty") {
			options.setup = true;
			options.buildPty = true;
			continue;
		}
		if (argument === "--help" || argument === "-h") {
			options.help = true;
			continue;
		}
		const equals = argument.indexOf("=");
		const name = equals === -1 ? argument : argument.slice(0, equals);
		if (name !== "--version") throw new Error(`Unknown update option: ${name}`);
		const value = equals === -1 ? argv[++index] : argument.slice(equals + 1);
		if (!value || !VERSION_PATTERN.test(value)) {
			throw new Error("Invalid version for --version (expected X.Y.Z)");
		}
		options.version = value;
	}
	return options;
}

/**
 * Infers the npm global prefix from an installed `hasilan-code` package root.
 * Returns `undefined` for source checkouts (e.g. `packages/web-harness`).
 */
export function detectInstallPrefix(
	packageRoot: string,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (platform === "win32") {
		const normalized = win32.normalize(packageRoot).replace(/[\\/]+$/, "");
		const parts = normalized.split("\\");
		const length = parts.length;
		if (
			length >= 3 &&
			parts[length - 1].toLowerCase() === "hasilan-code" &&
			parts[length - 2].toLowerCase() === "node_modules"
		) {
			return win32.dirname(win32.dirname(normalized));
		}
		return undefined;
	}
	const normalized = posix.normalize(packageRoot).replace(/\/+$/, "");
	const parts = normalized.split("/");
	const length = parts.length;
	if (
		length >= 4 &&
		parts[length - 1] === "hasilan-code" &&
		parts[length - 2] === "node_modules" &&
		parts[length - 3] === "lib"
	) {
		return posix.dirname(posix.dirname(posix.dirname(normalized)));
	}
	return undefined;
}

export interface RunSelfUpdateOptions {
	packageRoot: string;
	currentVersion: string;
	args: string[];
	platform?: NodeJS.Platform;
	fetchImpl?: typeof fetch;
	log?: (line: string) => void;
}

export async function runSelfUpdate(options: RunSelfUpdateOptions): Promise<void> {
	const parsed = parseUpdateArgs(options.args);
	const log = options.log ?? ((line: string) => console.log(line));
	if (parsed.help) {
		log(UPDATE_HELP);
		return;
	}
	const fetchImpl = options.fetchImpl ?? fetch;
	const platform = options.platform ?? process.platform;
	const release = await fetchLatestRelease(fetchImpl, parsed.version);
	const newer = isNewerVersion(options.currentVersion, release.version);
	const same = options.currentVersion === release.version;

	if (parsed.checkOnly) {
		if (newer) {
			log(`Update available: Hasilan Code ${options.currentVersion} -> ${release.version}`);
			log(`Release: ${release.releaseUrl}`);
			log("Run `hasilan-code update` to install.");
		} else if (same) {
			log(`Hasilan Code ${options.currentVersion} is up to date.`);
		} else {
			log(`Installed version (${options.currentVersion}) is newer than latest release (${release.version}).`);
		}
		return;
	}

	if (!parsed.force && !parsed.version && !newer) {
		log(`Hasilan Code ${options.currentVersion} is already up to date.`);
		return;
	}
	if (!parsed.force && parsed.version && same) {
		log(`Hasilan Code ${options.currentVersion} is already installed. Use --force to reinstall.`);
		return;
	}

	const prefix = detectInstallPrefix(options.packageRoot, platform);
	if (!prefix) {
		throw new Error(
			"Source checkout detected; cannot self-update in place. Update with `git pull && npm run build:hasilan`.",
		);
	}

	const filename = `hasilan-code-${release.version}.tgz`;
	const assets = new Map(release.assets.map((asset) => [asset.name, asset.browserDownloadUrl]));
	for (const name of [filename, "SHA256SUMS"]) {
		const rawUrl = assets.get(name);
		const url = new URL(rawUrl ?? "about:blank");
		if (
			url.protocol !== "https:" ||
			url.hostname !== "github.com" ||
			!url.pathname.startsWith(`/seipass/hasilan-code/releases/download/${release.tagName}/`)
		) {
			throw new Error(`Missing or invalid release asset: ${name}`);
		}
	}

	log(`Updating Hasilan Code ${options.currentVersion} -> ${release.version}...`);
	const checksumsUrl = assets.get("SHA256SUMS");
	const tarballUrl = assets.get(filename);
	if (!checksumsUrl || !tarballUrl) throw new Error("Release asset URLs missing");

	const checksumsResponse = await fetchImpl(checksumsUrl);
	if (!checksumsResponse.ok) throw new Error(`Checksum download failed: HTTP ${checksumsResponse.status}`);
	const expected = (await checksumsResponse.text())
		.split(/\r?\n/)
		.map((line) => /^([a-f0-9]{64}) {2}(.+)$/.exec(line))
		.find((entry) => entry?.[2] === filename)?.[1];
	if (!expected) throw new Error(`Release checksum missing for ${filename}`);

	const temporary = await mkdtemp(join(tmpdir(), "hasilan-update-"));
	try {
		const artifact = join(temporary, filename);
		const download = await fetchImpl(tarballUrl);
		if (!download.ok || !download.body) throw new Error(`Package download failed: HTTP ${download.status}`);
		const hash = createHash("sha256");
		await pipeline(
			Readable.fromWeb(download.body as Parameters<typeof Readable.fromWeb>[0]),
			new Transform({
				transform(chunk, _encoding, callback) {
					hash.update(chunk);
					callback(null, chunk);
				},
			}),
			createWriteStream(artifact),
		);
		if (hash.digest("hex") !== expected) {
			throw new Error("Package checksum mismatch; update cancelled");
		}
		const command = platform === "win32" ? "cmd.exe" : "npm";
		const npmPrefix = platform === "win32" ? ["/d", "/s", "/c", "npm"] : [];
		if (platform === "win32" && /[&|<>^%\r\n"]/.test(prefix + artifact)) {
			throw new Error("Windows installation paths cannot contain command-shell metacharacters");
		}
		const install = spawnSync(
			command,
			[
				...npmPrefix,
				"install",
				"--global",
				"--ignore-scripts",
				"--no-audit",
				"--no-fund",
				"--prefix",
				prefix,
				artifact,
			],
			{ stdio: "inherit" },
		);
		if (install.error) throw install.error;
		if (install.status !== 0) {
			throw new Error(
				`npm update failed. You can also update manually with: npm install -g --ignore-scripts hasilan-code@${release.version}`,
			);
		}
		const directory =
			platform === "win32"
				? join(prefix, "node_modules/hasilan-code")
				: join(prefix, "lib/node_modules/hasilan-code");
		const cli = join(directory, "bin/hasilan-code.mjs");
		const check = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
		if (check.status !== 0 || !check.stdout.startsWith(`Hasilan Code ${release.version} `)) {
			throw new Error("Updated command verification failed");
		}
		if (parsed.setup) {
			const result = spawnSync(process.execPath, [cli, "setup", ...(parsed.buildPty ? ["--build-pty"] : [])], {
				stdio: "inherit",
			});
			if (result.error) throw result.error;
			if (result.status !== 0) {
				throw new Error("Package updated, but setup failed; rerun `hasilan-code setup`");
			}
		}
		log(`Updated to ${check.stdout.trim()}`);
		if (platform === "linux" && !parsed.buildPty) {
			const ptyCheck = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					"import { createRequire } from 'node:module'; createRequire(process.argv[1])('node-pty');",
					join(directory, "package.json"),
				],
				{ stdio: "ignore" },
			);
			if (ptyCheck.status !== 0) {
				log("Terminal support needs a native rebuild on Linux. Run: hasilan-code setup --build-pty");
			}
		}
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
