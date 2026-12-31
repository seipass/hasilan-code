import { useState } from "react";
import type { AcpModeOption } from "../shared/external-agents.ts";
import { Icon } from "./Icon.tsx";
import "./PlanImplementationBar.css";

export const PLAN_IMPLEMENTATION_PROMPT = "この計画に沿って実装を進めてください。";

const PLAN_MODE_PATTERN = /(?:^|[_-])plan(?:$|[_-])|^architect$/i;
const PRIMARY_IMPL_PATTERN = /^(?:build|default|code|agent|edit|normal)$/i;
const SECONDARY_IMPL_PATTERN = /^(?:accept[-_]?edits|auto)$/i;

export function isExternalPlanMode(modeId: string | undefined): boolean {
	if (!modeId) return false;
	return PLAN_MODE_PATTERN.test(modeId.trim());
}

export interface ResolvedImplementationModes {
	primary: AcpModeOption;
	secondary?: AcpModeOption;
}

export function resolveImplementationModes(
	modes: readonly AcpModeOption[],
	defaultModeId?: string,
): ResolvedImplementationModes | undefined {
	const nonPlan = modes.filter((mode) => !isExternalPlanMode(mode.id));
	if (nonPlan.length === 0) return undefined;

	const primary =
		(defaultModeId ? nonPlan.find((mode) => mode.id === defaultModeId) : undefined) ??
		nonPlan.find((mode) => PRIMARY_IMPL_PATTERN.test(mode.id)) ??
		nonPlan[0]!;

	const secondary = nonPlan.find(
		(mode) => mode.id !== primary.id && SECONDARY_IMPL_PATTERN.test(mode.id),
	);

	return { primary, ...(secondary ? { secondary } : {}) };
}

export function PlanImplementationBar({
	modes,
	defaultModeId,
	codexDirect = false,
	disabled = false,
	onImplement,
	onDismiss,
}: {
	modes: readonly AcpModeOption[];
	defaultModeId?: string;
	codexDirect?: boolean;
	disabled?: boolean;
	onImplement: (targetModeId?: string) => Promise<void>;
	onDismiss: () => void;
}) {
	const [busyModeId, setBusyModeId] = useState<string>();
	const resolved = codexDirect ? undefined : resolveImplementationModes(modes, defaultModeId);
	if (!codexDirect && !resolved) return null;

	const busy = busyModeId !== undefined;
	const trigger = (modeId?: string) => {
		if (busy || disabled) return;
		setBusyModeId(modeId ?? "__codex__");
		void onImplement(modeId).finally(() => {
			setBusyModeId(undefined);
		});
	};

	return (
		<div className="plan-impl-bar" role="region" aria-label="計画の実装開始">
			<span className="plan-impl-label">
				<Icon name="sparkles" size="inline" className="plan-impl-icon" />
				<span>{codexDirect ? "提案された計画を実装しますか？" : "Plan モードの計画を実装しますか？"}</span>
			</span>
			<div className="plan-impl-actions">
				{codexDirect ? (
					<button
						type="button"
						className="plan-impl-primary"
						disabled={busy || disabled}
						onClick={() => trigger(undefined)}
					>
						{busy ? "開始中…" : "計画に沿って実装を開始"}
					</button>
				) : (
					<>
						<button
							type="button"
							className="plan-impl-primary"
							disabled={busy || disabled}
							onClick={() => trigger(resolved!.primary.id)}
						>
							{busyModeId === resolved!.primary.id ? "切り替え中…" : `${resolved!.primary.name} で実装を開始`}
						</button>
						{resolved!.secondary && (
							<button
								type="button"
								className="plan-impl-secondary"
								disabled={busy || disabled}
								onClick={() => trigger(resolved!.secondary!.id)}
							>
								{busyModeId === resolved!.secondary.id ? "切り替え中…" : `${resolved!.secondary.name} で実装`}
							</button>
						)}
					</>
				)}
				<button
					type="button"
					className="plan-impl-dismiss"
					disabled={busy}
					aria-label="計画の実装提案を閉じる"
					title="閉じる（Plan モードのまま続ける）"
					onClick={onDismiss}
				>
					<Icon name="close" size="inline" />
				</button>
			</div>
		</div>
	);
}
