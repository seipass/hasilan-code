export type CompatibilityStatus = "supported" | "graceful" | "unsupported" | "broken";

export interface ProviderCompatibilityPolicy {
	readonly providerId: string;
	readonly versionPattern: RegExp;
	readonly minSupported: readonly [number, number, number];
	readonly minGraceful?: readonly [number, number, number];
	readonly brokenVersions?: readonly string[];
	readonly recommendedVersion: string;
	readonly upgradeHint: string;
}

export interface ProviderCompatibilityAssessment {
	readonly providerId: string;
	readonly rawVersion?: string;
	readonly parsedVersion?: string;
	readonly status: CompatibilityStatus;
	readonly recommendedVersion?: string;
	readonly advisory?: string;
}

const DEFAULT_POLICIES: readonly ProviderCompatibilityPolicy[] = [
	{
		providerId: "codex",
		versionPattern: /(\d+)\.(\d+)\.(\d+)/,
		minSupported: [0, 30, 0],
		minGraceful: [0, 20, 0],
		recommendedVersion: "0.30.0+",
		upgradeHint: "Codex CLI を最新バージョンへ更新してください (`npm i -g @openai/codex`)。",
	},
	{
		providerId: "claude-code",
		versionPattern: /(\d+)\.(\d+)\.(\d+)/,
		minSupported: [1, 0, 0],
		minGraceful: [0, 2, 0],
		recommendedVersion: "1.0.0+",
		upgradeHint: "Claude Code CLI を更新してください。",
	},
	{
		providerId: "opencode",
		versionPattern: /(\d+)\.(\d+)\.(\d+)/,
		minSupported: [0, 10, 0],
		minGraceful: [0, 5, 0],
		recommendedVersion: "0.10.0+",
		upgradeHint: "OpenCode CLI を最新バージョンへ更新してください。",
	},
	{
		providerId: "antigravity",
		versionPattern: /(\d+)\.(\d+)\.(\d+)/,
		minSupported: [1, 5, 22],
		minGraceful: [1, 0, 0],
		recommendedVersion: "1.5.22+",
		upgradeHint: "Antigravity CLI を最新バージョンへ更新してください（利用上限確認には 1.5.22 以上が必要）。",
	},
	{
		providerId: "copilot",
		versionPattern: /(\d+)\.(\d+)\.(\d+)/,
		minSupported: [0, 1, 0],
		minGraceful: [0, 0, 1],
		recommendedVersion: "0.1.0+",
		upgradeHint: "GitHub Copilot CLI を最新バージョンへ更新してください。",
	},
];

function compareSemver(a: readonly [number, number, number], b: readonly [number, number, number]): number {
	for (let i = 0; i < 3; i++) {
		const diff = a[i]! - b[i]!;
		if (diff !== 0) return diff;
	}
	return 0;
}

export function assessProviderCompatibility(
	providerId: string,
	rawVersion: string | undefined,
	policies: readonly ProviderCompatibilityPolicy[] = DEFAULT_POLICIES,
): ProviderCompatibilityAssessment {
	const policy = policies.find((entry) => entry.providerId === providerId);
	if (!policy) {
		return { providerId, rawVersion, status: "supported" };
	}
	if (!rawVersion) {
		return {
			providerId,
			status: "graceful",
			recommendedVersion: policy.recommendedVersion,
			advisory: `バージョンを取得できませんでした。推奨バージョン: ${policy.recommendedVersion}`,
		};
	}
	const match = policy.versionPattern.exec(rawVersion.trim());
	if (!match) {
		return {
			providerId,
			rawVersion,
			status: "graceful",
			recommendedVersion: policy.recommendedVersion,
			advisory: `バージョン形式を判定できませんでした (${rawVersion})。推奨: ${policy.recommendedVersion}`,
		};
	}
	const semver: readonly [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const parsedVersion = `${semver[0]}.${semver[1]}.${semver[2]}`;

	if (policy.brokenVersions?.includes(parsedVersion)) {
		return {
			providerId,
			rawVersion,
			parsedVersion,
			status: "broken",
			recommendedVersion: policy.recommendedVersion,
			advisory: `${providerId} ${parsedVersion} には既知の不具合があります。${policy.upgradeHint}`,
		};
	}
	if (compareSemver(semver, policy.minSupported) >= 0) {
		return {
			providerId,
			rawVersion,
			parsedVersion,
			status: "supported",
			recommendedVersion: policy.recommendedVersion,
		};
	}
	if (policy.minGraceful && compareSemver(semver, policy.minGraceful) >= 0) {
		return {
			providerId,
			rawVersion,
			parsedVersion,
			status: "graceful",
			recommendedVersion: policy.recommendedVersion,
			advisory: `${providerId} ${parsedVersion} は一部機能が制限されます。${policy.upgradeHint}`,
		};
	}
	return {
		providerId,
		rawVersion,
		parsedVersion,
		status: "unsupported",
		recommendedVersion: policy.recommendedVersion,
		advisory: `${providerId} ${parsedVersion} はサポート対象外です（推奨: ${policy.recommendedVersion}）。${policy.upgradeHint}`,
	};
}
