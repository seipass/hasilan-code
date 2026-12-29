import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const AUR_PACKAGE_NAME = "hasilan-code-bin";
export const AUR_DESCRIPTION = "Hasilan Code desktop application (local single-user AI coding workbench)";
export const AUR_URL = "https://github.com/seipass/hasilan-code";
export const AUR_LICENSE = "GPL-3.0-only";
export const AUR_DEPENDS = [
	"alsa-lib",
	"at-spi2-core",
	"cairo",
	"dbus",
	"expat",
	"glib2",
	"glibc",
	"gtk3",
	"libcups",
	"libdrm",
	"libnotify",
	"libx11",
	"libxcb",
	"libxcomposite",
	"libxdamage",
	"libxext",
	"libxfixes",
	"libxkbcommon",
	"libxrandr",
	"mesa",
	"nspr",
	"nss",
	"pango",
	"zlib",
];
export const AUR_OPTDEPENDS = ["libappindicator-gtk3: system tray support"];

function validateVersion(version) {
	if (!/^\d+\.\d+\.\d+$/.test(version)) {
		throw new Error(`Invalid AUR pkgver (expected X.Y.Z): ${version}`);
	}
	return version;
}

function validatePkgrel(pkgrel) {
	const value = String(pkgrel ?? "1");
	if (!/^[1-9]\d*$/.test(value)) {
		throw new Error(`Invalid AUR pkgrel: ${value}`);
	}
	return value;
}

function validateSha256(sha256) {
	const normalized = String(sha256 ?? "")
		.trim()
		.toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(normalized)) {
		throw new Error(`Invalid SHA-256 digest: ${sha256}`);
	}
	return normalized;
}

export function debFilename(version) {
	const valid = validateVersion(version);
	return `Hasilan-Code-${valid}-linux-amd64.deb`;
}

export function debDownloadUrl(version) {
	const valid = validateVersion(version);
	return `${AUR_URL}/releases/download/hasilan-v${valid}/${debFilename(valid)}`;
}

export function extractDebSha256(sumsText, version) {
	const target = debFilename(version);
	for (const rawLine of sumsText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
		if (match && match[2].trim() === target) {
			return validateSha256(match[1]);
		}
	}
	throw new Error(`Missing SHA-256 entry for ${target} in SHA256SUMS`);
}

export function renderPkgbuild({ version, pkgrel = "1", sha256, maintainer = "Hasilan <noreply@hasilan.dev>" }) {
	const pkgver = validateVersion(version);
	const rel = validatePkgrel(pkgrel);
	const digest = validateSha256(sha256);
	const depsLines = AUR_DEPENDS.map((dep) => `  '${dep}'`).join("\n");
	const optDepsLines = AUR_OPTDEPENDS.map((dep) => `  '${dep}'`).join("\n");

	return `# Maintainer: ${maintainer}
pkgname=${AUR_PACKAGE_NAME}
pkgver=${pkgver}
pkgrel=${rel}
pkgdesc="${AUR_DESCRIPTION}"
arch=('x86_64')
url="${AUR_URL}"
license=('${AUR_LICENSE}')
depends=(
${depsLines}
)
optdepends=(
${optDepsLines}
)
provides=('hasilan-code')
conflicts=('hasilan-code')
options=('!strip' '!debug')
noextract=("Hasilan-Code-\${pkgver}-linux-amd64.deb")
source_x86_64=("Hasilan-Code-\${pkgver}-linux-amd64.deb::${AUR_URL}/releases/download/hasilan-v\${pkgver}/Hasilan-Code-\${pkgver}-linux-amd64.deb")
sha256sums_x86_64=('${digest}')

package() {
  bsdtar -xOf "\${srcdir}/Hasilan-Code-\${pkgver}-linux-amd64.deb" data.tar.xz | bsdtar -xf - -C "\${pkgdir}"
  chmod -R go-w "\${pkgdir}/opt/hCode"
  if [[ -f "\${pkgdir}/opt/hCode/chrome-sandbox" ]]; then
    chmod 4755 "\${pkgdir}/opt/hCode/chrome-sandbox"
  fi
  install -dm755 "\${pkgdir}/usr/bin"
  ln -sf /opt/hCode/hCode "\${pkgdir}/usr/bin/hcode"
  ln -sf /opt/hCode/hCode "\${pkgdir}/usr/bin/hasilan-code"
  install -dm755 "\${pkgdir}/usr/share/licenses/\${pkgname}"
  if [[ -f "\${pkgdir}/opt/hCode/resources/harness/node_modules/hasilan-code/LICENSE" ]]; then
    install -Dm644 "\${pkgdir}/opt/hCode/resources/harness/node_modules/hasilan-code/LICENSE" "\${pkgdir}/usr/share/licenses/\${pkgname}/LICENSE"
  fi
  if [[ -f "\${pkgdir}/opt/hCode/resources/harness/node_modules/hasilan-code/LICENSE-PI-MIT" ]]; then
    install -Dm644 "\${pkgdir}/opt/hCode/resources/harness/node_modules/hasilan-code/LICENSE-PI-MIT" "\${pkgdir}/usr/share/licenses/\${pkgname}/LICENSE-PI-MIT"
  fi
}
`;
}

export function renderSrcinfo({ version, pkgrel = "1", sha256 }) {
	const pkgver = validateVersion(version);
	const rel = validatePkgrel(pkgrel);
	const digest = validateSha256(sha256);
	const file = debFilename(pkgver);
	const url = debDownloadUrl(pkgver);
	const lines = [
		`pkgbase = ${AUR_PACKAGE_NAME}`,
		`\tpkgdesc = ${AUR_DESCRIPTION}`,
		`\tpkgver = ${pkgver}`,
		`\tpkgrel = ${rel}`,
		`\turl = ${AUR_URL}`,
		"\tarch = x86_64",
		`\tlicense = ${AUR_LICENSE}`,
		...AUR_DEPENDS.map((dep) => `\tdepends = ${dep}`),
		...AUR_OPTDEPENDS.map((dep) => `\toptdepends = ${dep}`),
		"\tprovides = hasilan-code",
		"\tconflicts = hasilan-code",
		`\tnoextract = ${file}`,
		"\toptions = !strip",
		"\toptions = !debug",
		`\tsource_x86_64 = ${file}::${url}`,
		`\tsha256sums_x86_64 = ${digest}`,
		"",
		`pkgname = ${AUR_PACKAGE_NAME}`,
		"",
	];
	return lines.join("\n");
}

function parseArgs(argv) {
	const options = {
		version: undefined,
		pkgrel: "1",
		sha256: undefined,
		sha256sums: undefined,
		out: "packaging/aur/hasilan-code-bin",
		maintainer: undefined,
		check: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--version" && argv[i + 1]) options.version = argv[++i];
		else if (arg === "--pkgrel" && argv[i + 1]) options.pkgrel = argv[++i];
		else if (arg === "--sha256" && argv[i + 1]) options.sha256 = argv[++i];
		else if (arg === "--sha256sums" && argv[i + 1]) options.sha256sums = argv[++i];
		else if (arg === "--out" && argv[i + 1]) options.out = argv[++i];
		else if (arg === "--maintainer" && argv[i + 1]) options.maintainer = argv[++i];
		else if (arg === "--check") options.check = true;
		else throw new Error(`Unknown argument: ${arg}`);
	}
	return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const options = parseArgs(process.argv.slice(2));
	const version =
		options.version ?? JSON.parse(readFileSync(join(root, "apps/desktop/package.json"), "utf8")).version;
	const sha256 = options.sha256sums
		? extractDebSha256(readFileSync(resolve(options.sha256sums), "utf8"), version)
		: options.sha256;
	if (!sha256) {
		throw new Error("Specify --sha256 <digest> or --sha256sums <path>");
	}
	const outDir = resolve(root, options.out);
	const pkgbuild = renderPkgbuild({
		version,
		pkgrel: options.pkgrel,
		sha256,
		...(options.maintainer ? { maintainer: options.maintainer } : {}),
	});
	const srcinfo = renderSrcinfo({ version, pkgrel: options.pkgrel, sha256 });
	const pkgbuildPath = join(outDir, "PKGBUILD");
	const srcinfoPath = join(outDir, ".SRCINFO");

	if (options.check) {
		if (readFileSync(pkgbuildPath, "utf8") !== pkgbuild || readFileSync(srcinfoPath, "utf8") !== srcinfo) {
			throw new Error("AUR PKGBUILD or .SRCINFO is out of sync; regenerate with scripts/generate-aur-pkgbuild.mjs");
		}
		console.log(`AUR files are up to date (${AUR_PACKAGE_NAME} ${version}-${options.pkgrel}).`);
	} else {
		mkdirSync(outDir, { recursive: true });
		writeFileSync(pkgbuildPath, pkgbuild);
		writeFileSync(srcinfoPath, srcinfo);
		console.log(`Generated ${pkgbuildPath} and ${srcinfoPath} (${AUR_PACKAGE_NAME} ${version}-${options.pkgrel}).`);
	}
}
