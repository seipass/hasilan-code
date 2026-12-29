import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	AUR_PACKAGE_NAME,
	debDownloadUrl,
	debFilename,
	extractDebSha256,
	renderPkgbuild,
	renderSrcinfo,
} from "./generate-aur-pkgbuild.mjs";

const SAMPLE_SHA = "a8f17768b11f872bfddab7b5ed9ec66190ad45b7618f0180a97fe60f97239a0d";

test("extractDebSha256 extracts the Linux amd64 deb digest from SHA256SUMS", () => {
	const sums = [
		"42d13a11ee4541f18b7d85424d45f024706a6c9047a619939e7100c332802721  hasilan-code-0.6.0.tgz",
		`${SAMPLE_SHA.toUpperCase()}  Hasilan-Code-0.6.0-linux-amd64.deb`,
		"6d93c96823b211f0d1ba01661e56c0ab6fe2f21a064dbf32c64ed77d18f782aa  Hasilan-Code-0.6.0-linux-x86_64.AppImage",
	].join("\n");
	assert.equal(extractDebSha256(sums, "0.6.0"), SAMPLE_SHA);
});

test("extractDebSha256 throws when the target deb entry is missing", () => {
	assert.throws(
		() => extractDebSha256(`${SAMPLE_SHA}  Hasilan-Code-0.5.0-linux-amd64.deb\n`, "0.6.0"),
		/Missing SHA-256 entry/,
	);
});

test("renderPkgbuild and renderSrcinfo validate inputs and include expected metadata", () => {
	const pkgbuild = renderPkgbuild({ version: "0.6.0", sha256: SAMPLE_SHA });
	const srcinfo = renderSrcinfo({ version: "0.6.0", sha256: SAMPLE_SHA });
	assert.match(pkgbuild, new RegExp(`^pkgname=${AUR_PACKAGE_NAME}$`, "m"));
	assert.match(pkgbuild, /^pkgver=0\.6\.0$/m);
	assert.match(pkgbuild, new RegExp(`sha256sums_x86_64=\\('${SAMPLE_SHA}'\\)`));
	assert.match(srcinfo, new RegExp(`^\tsource_x86_64 = ${debFilename("0.6.0")}::${debDownloadUrl("0.6.0")}$`, "m"));
	assert.match(srcinfo, new RegExp(`^\tsha256sums_x86_64 = ${SAMPLE_SHA}$`, "m"));
	assert.throws(() => renderPkgbuild({ version: "v0.6.0", sha256: SAMPLE_SHA }), /Invalid AUR pkgver/);
	assert.throws(() => renderPkgbuild({ version: "0.6.0", sha256: "not-a-sha" }), /Invalid SHA-256 digest/);
	assert.throws(() => renderSrcinfo({ version: "0.6.0", pkgrel: "0", sha256: SAMPLE_SHA }), /Invalid AUR pkgrel/);
});

test("checked-in packaging/aur/hasilan-code-bin files match the generator output", () => {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const pkgbuild = readFileSync(`${root}packaging/aur/hasilan-code-bin/PKGBUILD`, "utf8");
	const srcinfo = readFileSync(`${root}packaging/aur/hasilan-code-bin/.SRCINFO`, "utf8");
	const versionMatch = /^pkgver=(.+)$/m.exec(pkgbuild);
	const shaMatch = /^sha256sums_x86_64=\('([0-9a-f]{64})'\)$/m.exec(pkgbuild);
	const pkgrelMatch = /^pkgrel=(.+)$/m.exec(pkgbuild);
	assert.ok(versionMatch && shaMatch && pkgrelMatch);
	assert.equal(pkgbuild, renderPkgbuild({ version: versionMatch[1], pkgrel: pkgrelMatch[1], sha256: shaMatch[1] }));
	assert.equal(srcinfo, renderSrcinfo({ version: versionMatch[1], pkgrel: pkgrelMatch[1], sha256: shaMatch[1] }));
});
