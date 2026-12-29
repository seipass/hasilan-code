import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

export const APT_ORIGIN = "Hasilan Code";
export const APT_LABEL = "Hasilan Code";
export const APT_SUITE = "stable";
export const APT_CODENAME = "stable";
export const APT_DESCRIPTION = "Hasilan Code APT repository for Debian and Ubuntu";

const AR_MAGIC = "!<arch>\n";
const GENERATED_PACKAGE_FIELDS = new Set(["filename", "size", "md5sum", "sha1", "sha256", "sha512"]);

function digestHex(algorithm, buffer) {
	return createHash(algorithm).update(buffer).digest("hex");
}

export function extractFileSha256(sumsText, filename) {
	for (const rawLine of sumsText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
		if (match && match[2].trim() === filename) {
			return match[1].toLowerCase();
		}
	}
	throw new Error(`Missing SHA-256 entry for ${filename} in SHA256SUMS`);
}

function readArMembers(debBuffer) {
	if (debBuffer.length < AR_MAGIC.length || debBuffer.subarray(0, AR_MAGIC.length).toString("ascii") !== AR_MAGIC) {
		throw new Error("Invalid .deb archive: missing ar magic header");
	}
	const members = new Map();
	let offset = AR_MAGIC.length;
	while (offset + 60 <= debBuffer.length) {
		const rawName = debBuffer.subarray(offset, offset + 16).toString("ascii").trim();
		const name = rawName.endsWith("/") ? rawName.slice(0, -1) : rawName;
		const sizeText = debBuffer.subarray(offset + 48, offset + 58).toString("ascii").trim();
		const size = Number.parseInt(sizeText, 10);
		if (!Number.isFinite(size) || size < 0 || offset + 60 + size > debBuffer.length) {
			throw new Error(`Invalid .deb ar member header for "${name}"`);
		}
		offset += 60;
		members.set(name, debBuffer.subarray(offset, offset + size));
		offset += size + (size % 2);
	}
	return members;
}

function extractTarFile(tarBuffer, targetNames) {
	let offset = 0;
	while (offset + 512 <= tarBuffer.length) {
		const header = tarBuffer.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const nameField = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
		const prefixField = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
		const fullName = prefixField ? `${prefixField}/${nameField}` : nameField;
		const normalizedName = fullName.replace(/^\.\//, "");
		const sizeField = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
		const size = sizeField ? Number.parseInt(sizeField, 8) : 0;
		const typeFlag = header[156];
		offset += 512;
		if (!Number.isFinite(size) || size < 0 || offset + size > tarBuffer.length) {
			throw new Error(`Invalid tar entry size for "${fullName}"`);
		}
		if ((typeFlag === 0 || typeFlag === 48) && targetNames.has(normalizedName)) {
			return tarBuffer.subarray(offset, offset + size).toString("utf8");
		}
		offset += Math.ceil(size / 512) * 512;
	}
	throw new Error("Missing control file inside .deb control archive");
}

function decompressControlTar(memberName, memberBuffer) {
	if (memberName === "control.tar") return memberBuffer;
	if (memberName === "control.tar.gz") return gunzipSync(memberBuffer);
	if (memberName === "control.tar.xz") {
		return execFileSync("xz", ["-dc"], { input: memberBuffer, maxBuffer: 64 * 1024 * 1024 });
	}
	if (memberName === "control.tar.zst") {
		return execFileSync("zstd", ["-dc"], { input: memberBuffer, maxBuffer: 64 * 1024 * 1024 });
	}
	throw new Error(`Unsupported .deb control archive format: ${memberName}`);
}

export function extractDebControlFromBuffer(debBuffer) {
	const members = readArMembers(debBuffer);
	if (!members.has("debian-binary")) {
		throw new Error("Invalid .deb archive: missing debian-binary member");
	}
	for (const candidate of ["control.tar.xz", "control.tar.gz", "control.tar.zst", "control.tar"]) {
		const archive = members.get(candidate);
		if (archive) {
			const tarBuffer = decompressControlTar(candidate, archive);
			return extractTarFile(tarBuffer, new Set(["control"]));
		}
	}
	throw new Error("Invalid .deb archive: missing control.tar member");
}

export function parseControlFields(controlText) {
	const fields = new Map();
	let currentKey = null;
	for (const rawLine of controlText.replace(/\r\n/g, "\n").split("\n")) {
		if (rawLine === "") continue;
		if (rawLine.startsWith(" ") || rawLine.startsWith("\t")) {
			if (currentKey) {
				fields.set(currentKey, `${fields.get(currentKey)}\n${rawLine}`);
			}
			continue;
		}
		const colonIndex = rawLine.indexOf(":");
		if (colonIndex <= 0) {
			throw new Error(`Invalid Debian control field line: ${rawLine}`);
		}
		currentKey = rawLine.slice(0, colonIndex).trim().toLowerCase();
		fields.set(currentKey, rawLine.slice(colonIndex + 1).trim());
	}
	for (const required of ["package", "version", "architecture"]) {
		if (!fields.get(required)) {
			throw new Error(`Debian control file is missing required field: ${required}`);
		}
	}
	return {
		packageName: fields.get("package"),
		version: fields.get("version"),
		architecture: fields.get("architecture"),
	};
}

export function renderPackagesStanza({ controlText, filename, debBuffer }) {
	if (!filename || filename.includes("/") || filename.includes("\\") || filename.startsWith(".")) {
		throw new Error(`APT flat repository filename must be a bare filename: ${filename}`);
	}
	parseControlFields(controlText);

	const rawLines = controlText.replace(/\r\n/g, "\n").trimEnd().split("\n");
	const beforeDescription = [];
	const descriptionLines = [];
	let inDescription = false;
	let skippingGeneratedField = false;

	for (const line of rawLines) {
		if (line === "") continue;
		if (line.startsWith(" ") || line.startsWith("\t")) {
			if (skippingGeneratedField) continue;
			if (inDescription) descriptionLines.push(line);
			else beforeDescription.push(line);
			continue;
		}
		const colonIndex = line.indexOf(":");
		const key = colonIndex > 0 ? line.slice(0, colonIndex).trim().toLowerCase() : "";
		if (GENERATED_PACKAGE_FIELDS.has(key)) {
			skippingGeneratedField = true;
			inDescription = false;
			continue;
		}
		skippingGeneratedField = false;
		if (key === "description") {
			inDescription = true;
			descriptionLines.push(line);
		} else {
			inDescription = false;
			beforeDescription.push(line);
		}
	}

	const metadataLines = [
		`Filename: ${filename}`,
		`Size: ${debBuffer.length}`,
		`MD5sum: ${digestHex("md5", debBuffer)}`,
		`SHA1: ${digestHex("sha1", debBuffer)}`,
		`SHA256: ${digestHex("sha256", debBuffer)}`,
		`SHA512: ${digestHex("sha512", debBuffer)}`,
	];

	return `${[...beforeDescription, ...metadataLines, ...descriptionLines].join("\n")}\n`;
}

export function formatAptDate(date = new Date()) {
	return date.toUTCString().replace(/GMT$/, "UTC");
}

export function renderReleaseFile({ entries, architectures, date = new Date() }) {
	const uniqueArchitectures = [...new Set(architectures)].sort();
	if (uniqueArchitectures.length === 0) {
		throw new Error("APT Release file requires at least one architecture");
	}
	const sortedEntries = [...entries].sort((a, b) => a.name.localeCompare(b.name));
	const formatChecksumSection = (header, algorithm) => [
		`${header}:`,
		...sortedEntries.map((entry) => ` ${digestHex(algorithm, entry.buffer)} ${entry.buffer.length} ${entry.name}`),
	];

	return `${[
		`Origin: ${APT_ORIGIN}`,
		`Label: ${APT_LABEL}`,
		`Suite: ${APT_SUITE}`,
		`Codename: ${APT_CODENAME}`,
		`Date: ${formatAptDate(date)}`,
		`Architectures: ${uniqueArchitectures.join(" ")}`,
		`Description: ${APT_DESCRIPTION}`,
		...formatChecksumSection("MD5Sum", "md5"),
		...formatChecksumSection("SHA256", "sha256"),
		...formatChecksumSection("SHA512", "sha512"),
	].join("\n")}\n`;
}

export function buildAptRepo({ debPaths, outDir, sha256sumsText, date = new Date() }) {
	if (!debPaths || debPaths.length === 0) {
		throw new Error("Specify at least one --deb <path>");
	}
	const resolvedOutDir = resolve(outDir);
	mkdirSync(resolvedOutDir, { recursive: true });

	const stanzas = [];
	const architectures = [];
	const packages = [];

	for (const rawDebPath of debPaths) {
		const debPath = resolve(rawDebPath);
		const filename = basename(debPath);
		const debBuffer = readFileSync(debPath);
		if (sha256sumsText !== undefined) {
			const expectedSha = extractFileSha256(sha256sumsText, filename);
			const actualSha = digestHex("sha256", debBuffer);
			if (actualSha !== expectedSha) {
				throw new Error(`SHA-256 mismatch for ${filename}: expected ${expectedSha}, got ${actualSha}`);
			}
		}
		const controlText = extractDebControlFromBuffer(debBuffer);
		const meta = parseControlFields(controlText);
		architectures.push(meta.architecture);
		packages.push({ ...meta, filename });
		stanzas.push(renderPackagesStanza({ controlText, filename, debBuffer }));

		const destination = join(resolvedOutDir, filename);
		if (destination !== debPath) {
			copyFileSync(debPath, destination);
		}
	}

	const packagesText = `${stanzas.join("\n")}\n`;
	const packagesBuffer = Buffer.from(packagesText, "utf8");
	const packagesGzBuffer = gzipSync(packagesBuffer, { level: 9 });
	const releaseText = renderReleaseFile({
		entries: [
			{ name: "Packages", buffer: packagesBuffer },
			{ name: "Packages.gz", buffer: packagesGzBuffer },
		],
		architectures,
		date,
	});

	writeFileSync(join(resolvedOutDir, "Packages"), packagesBuffer);
	writeFileSync(join(resolvedOutDir, "Packages.gz"), packagesGzBuffer);
	writeFileSync(join(resolvedOutDir, "Release"), releaseText, "utf8");

	return { packages, outDir: resolvedOutDir };
}

function parseArgs(argv) {
	const options = {
		debs: [],
		sha256sums: undefined,
		out: undefined,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--deb" && argv[i + 1]) options.debs.push(argv[++i]);
		else if (arg === "--sha256sums" && argv[i + 1]) options.sha256sums = argv[++i];
		else if (arg === "--out" && argv[i + 1]) options.out = argv[++i];
		else throw new Error(`Unknown argument: ${arg}`);
	}
	if (!options.out) throw new Error("Specify --out <dir>");
	return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const options = parseArgs(process.argv.slice(2));
	const sha256sumsText = options.sha256sums ? readFileSync(resolve(options.sha256sums), "utf8") : undefined;
	const result = buildAptRepo({
		debPaths: options.debs,
		outDir: options.out,
		sha256sumsText,
	});
	const summary = result.packages.map((pkg) => `${pkg.packageName} ${pkg.version} (${pkg.architecture})`).join(", ");
	console.log(`Generated APT repository in ${result.outDir}: ${summary}.`);
}
