import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	APT_CODENAME,
	APT_LABEL,
	APT_ORIGIN,
	APT_SUITE,
	buildAptRepo,
	extractDebControlFromBuffer,
	extractFileSha256,
	formatAptDate,
	parseControlFields,
	renderPackagesStanza,
	renderReleaseFile,
} from "./generate-apt-repo.mjs";

function createTarBuffer(entries) {
	const chunks = [];
	for (const { name, content } of entries) {
		const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(name, 0, 100, "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header[156] = 48; // '0' regular file
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let checksum = 0;
		for (const byte of header) checksum += byte;
		header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		chunks.push(header);
		chunks.push(data);
		const remainder = data.length % 512;
		if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0));
	}
	chunks.push(Buffer.alloc(1024, 0));
	return Buffer.concat(chunks);
}

function createArBuffer(members) {
	const chunks = [Buffer.from("!<arch>\n", "ascii")];
	for (const { name, content } of members) {
		const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
		const header = Buffer.alloc(60, 0x20);
		header.write(name.padEnd(16, " "), 0, 16, "ascii");
		header.write("0".padEnd(12, " "), 16, 12, "ascii");
		header.write("0".padEnd(6, " "), 28, 6, "ascii");
		header.write("0".padEnd(6, " "), 34, 6, "ascii");
		header.write("100644".padEnd(8, " "), 40, 8, "ascii");
		header.write(String(data.length).padEnd(10, " "), 48, 10, "ascii");
		header.write("`\n", 58, 2, "ascii");
		chunks.push(header, data);
		if (data.length % 2 === 1) chunks.push(Buffer.from("\n", "ascii"));
	}
	return Buffer.concat(chunks);
}

function createSyntheticDeb(controlText) {
	const controlTarGz = gzipSync(createTarBuffer([{ name: "./control", content: controlText }]));
	const dataTarGz = gzipSync(createTarBuffer([]));
	return createArBuffer([
		{ name: "debian-binary", content: "2.0\n" },
		{ name: "control.tar.gz", content: controlTarGz },
		{ name: "data.tar.gz", content: dataTarGz },
	]);
}

const SAMPLE_CONTROL = [
	"Package: hasilan-code",
	"Version: 0.6.1",
	"Architecture: amd64",
	"Maintainer: Hasilan <noreply@hasilan.dev>",
	"Installed-Size: 574244",
	"Depends: libgtk-3-0t64 | libgtk-3-0, libnotify4",
	"Recommends: libayatana-appindicator3-1 | libappindicator3-1",
	"Provides: hcode",
	"Replaces: hcode",
	"Conflicts: hcode",
	"Section: devel",
	"Priority: optional",
	"Homepage: https://github.com/seipass/hasilan-code",
	"Description: Hasilan Code desktop application (local single-user AI coding workbench)",
	" Hasilan Code desktop application",
	"",
].join("\n");

test("extractDebControlFromBuffer and parseControlFields read control metadata from a .deb archive", () => {
	const deb = createSyntheticDeb(SAMPLE_CONTROL);
	const control = extractDebControlFromBuffer(deb);
	assert.equal(control, SAMPLE_CONTROL);
	assert.deepEqual(parseControlFields(control), {
		packageName: "hasilan-code",
		version: "0.6.1",
		architecture: "amd64",
	});
});

test("extractDebControlFromBuffer rejects invalid .deb archives", () => {
	assert.throws(() => extractDebControlFromBuffer(Buffer.from("not-an-ar-archive")), /missing ar magic header/);
	const withoutDebianBinary = createArBuffer([{ name: "control.tar.gz", content: Buffer.alloc(0) }]);
	assert.throws(() => extractDebControlFromBuffer(withoutDebianBinary), /missing debian-binary/);
});

test("renderPackagesStanza places checksums before Description and rejects paths with slashes", () => {
	const deb = createSyntheticDeb(SAMPLE_CONTROL);
	const stanza = renderPackagesStanza({
		controlText: SAMPLE_CONTROL,
		filename: "Hasilan-Code-0.6.1-linux-amd64.deb",
		debBuffer: deb,
	});
	const expectedSha256 = createHash("sha256").update(deb).digest("hex");
	assert.match(stanza, /^Filename: Hasilan-Code-0\.6\.1-linux-amd64\.deb$/m);
	assert.match(stanza, new RegExp(`^Size: ${deb.length}$`, "m"));
	assert.match(stanza, new RegExp(`^SHA256: ${expectedSha256}$`, "m"));
	assert.ok(stanza.indexOf("SHA512:") < stanza.indexOf("Description:"));

	assert.throws(
		() =>
			renderPackagesStanza({
				controlText: SAMPLE_CONTROL,
				filename: "./Hasilan-Code-0.6.1-linux-amd64.deb",
				debBuffer: deb,
			}),
		/bare filename/,
	);
});

test("buildAptRepo verifies SHA256SUMS and writes Packages, Packages.gz, and Release", () => {
	const temp = mkdtempSync(join(tmpdir(), "hasilan-apt-repo-test-"));
	try {
		const debName = "Hasilan-Code-0.6.1-linux-amd64.deb";
		const debPath = join(temp, debName);
		const debBuffer = createSyntheticDeb(SAMPLE_CONTROL);
		writeFileSync(debPath, debBuffer);

		const sha256 = createHash("sha256").update(debBuffer).digest("hex");
		const sumsText = `${sha256.toUpperCase()}  ${debName}\n`;
		assert.equal(extractFileSha256(sumsText, debName), sha256);

		const fixedDate = new Date("2026-12-29T08:00:00Z");
		const outDir = join(temp, "apt-out");
		const result = buildAptRepo({
			debPaths: [debPath],
			outDir,
			sha256sumsText: sumsText,
			date: fixedDate,
		});

		assert.deepEqual(result.packages, [
			{
				packageName: "hasilan-code",
				version: "0.6.1",
				architecture: "amd64",
				filename: debName,
			},
		]);

		const packagesBuffer = readFileSync(join(outDir, "Packages"));
		const packagesGzBuffer = readFileSync(join(outDir, "Packages.gz"));
		const releaseText = readFileSync(join(outDir, "Release"), "utf8");
		assert.deepEqual(gunzipSync(packagesGzBuffer), packagesBuffer);
		assert.deepEqual(readFileSync(join(outDir, debName)), debBuffer);

		const expectedRelease = renderReleaseFile({
			entries: [
				{ name: "Packages", buffer: packagesBuffer },
				{ name: "Packages.gz", buffer: packagesGzBuffer },
			],
			architectures: ["amd64"],
			date: fixedDate,
		});
		assert.equal(releaseText, expectedRelease);
		assert.match(releaseText, new RegExp(`^Origin: ${APT_ORIGIN}$`, "m"));
		assert.match(releaseText, new RegExp(`^Label: ${APT_LABEL}$`, "m"));
		assert.match(releaseText, new RegExp(`^Suite: ${APT_SUITE}$`, "m"));
		assert.match(releaseText, new RegExp(`^Codename: ${APT_CODENAME}$`, "m"));
		assert.match(releaseText, new RegExp(`^Date: ${formatAptDate(fixedDate)}$`, "m"));
		assert.match(releaseText, /^Architectures: amd64$/m);

		assert.throws(
			() =>
				buildAptRepo({
					debPaths: [debPath],
					outDir: join(temp, "bad-out"),
					sha256sumsText: `${"0".repeat(64)}  ${debName}\n`,
				}),
			/SHA-256 mismatch/,
		);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

test("packaging/deb maintainer scripts only use supported electron-builder macros and manage CLI symlinks", () => {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const allowedMacros = new Set(["executable", "sanitizedProductName"]);
	for (const relativePath of ["packaging/deb/after-install.sh", "packaging/deb/after-remove.sh"]) {
		const content = readFileSync(join(root, relativePath), "utf8");
		for (const match of content.matchAll(/\$\{([a-zA-Z]+)\}/g)) {
			assert.ok(allowedMacros.has(match[1]), `Unsupported electron-builder macro \${${match[1]}} in ${relativePath}`);
		}
		assert.match(content, /'hcode'/);
		assert.match(content, /'hasilan-code'/);
	}
	const afterRemove = readFileSync(join(root, "packaging/deb/after-remove.sh"), "utf8");
	assert.match(afterRemove, /if \[ "\$1" = "upgrade" \]; then/);
});
