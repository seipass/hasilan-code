import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import {
	type AcpModeOption,
	type ExternalApprovalMode,
	type ExternalRuntimeKind,
	getExternalRuntimeLabel,
} from "../shared/external-agents.ts";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";
import { Tooltip } from "./Tooltip.tsx";

const APPROVAL_MODE_META: Record<
	ExternalApprovalMode,
	{ next: ExternalApprovalMode; label: string; tooltip: string }
> = {
	"read-only": {
		next: "ask",
		label: "読み取り専用",
		tooltip: "読み取り専用・変更とコマンドを拒否（クリックで確認ありへ切替）",
	},
	ask: {
		next: "auto-edits",
		label: "確認あり",
		tooltip: "毎回確認（クリックで編集のみ自動承認へ切替）",
	},
	"auto-edits": {
		next: "auto",
		label: "編集のみ自動",
		tooltip: "編集のみ自動承認・コマンドは確認（クリックで全自動承認へ切替）",
	},
	auto: {
		next: "read-only",
		label: "自動承認",
		tooltip: "自動承認中（クリックで読み取り専用へ切替）",
	},
};

export interface ComposerModelControlProps {
	selectedModel?: { id: string; name?: string };
	selectedRuntime?: ExternalRuntimeKind;
	thinking?: ThinkingLevel;
	supportsThinkingControl: boolean;
	modelOpen: boolean;
	disabled: boolean;
	availableExternalModes: readonly AcpModeOption[];
	effectiveExternalMode?: string;
	effectiveApprovalMode: ExternalApprovalMode;
	onToggleModelMenu: () => void;
	onChangeExternalMode: (modeId: string) => void;
	onChangeApprovalMode: (mode: ExternalApprovalMode) => void;
}

export function ComposerModelControl({
	selectedModel,
	selectedRuntime,
	thinking,
	supportsThinkingControl,
	modelOpen,
	disabled,
	availableExternalModes,
	effectiveExternalMode,
	effectiveApprovalMode,
	onToggleModelMenu,
	onChangeExternalMode,
	onChangeApprovalMode,
}: ComposerModelControlProps) {
	const thinkingLabel = thinking ?? "自動";
	const runtimeTag = getExternalRuntimeLabel(selectedRuntime);
	const showExternalModeSelect = selectedRuntime === "acp" && availableExternalModes.length > 0;
	const showApprovalModeChip = !!selectedModel && !showExternalModeSelect;
	const activeExternalModeInfo = availableExternalModes.find((entry) => entry.id === effectiveExternalMode);
	const approvalMeta = APPROVAL_MODE_META[effectiveApprovalMode];
	const modeKey = `${effectiveExternalMode ?? ""} ${activeExternalModeInfo?.name ?? ""}`.toLowerCase();
	const externalModeTone = /\b(?:plan|planning|architect)\b/.test(modeKey)
		? "plan"
		: /\b(?:debug|triage)\b/.test(modeKey)
			? "debug"
			: /\b(?:ask|chat)\b/.test(modeKey)
				? "chat"
				: "default";

	return (
		<div className="model-control">
			<button
				className="composer-chip model-trigger"
				type="button"
				aria-haspopup="dialog"
				aria-expanded={modelOpen}
				disabled={disabled}
				data-unselected={!selectedModel ? "true" : undefined}
				aria-label={`モデル・Thinkingを選択: ${selectedModel?.name ?? selectedModel?.id ?? "未選択"} · ${thinkingLabel}`}
				title={`${selectedModel?.name ?? selectedModel?.id ?? "モデルを選択"} · ${thinkingLabel}`}
				onClick={onToggleModelMenu}
			>
				<Icon name="sparkles" size="inline" className="model-trigger-leading" />
				<span className="model-trigger-name">{selectedModel?.name ?? selectedModel?.id ?? "モデルを選択"}</span>
				{runtimeTag && <span className="model-runtime-badge">{runtimeTag}</span>}
				{supportsThinkingControl && (
					<span className="model-trigger-thinking" data-custom={thinking ? "true" : undefined}>
						{thinkingLabel}
					</span>
				)}
				<Icon name="chevronDown" className="model-trigger-chevron" size="inline" />
			</button>
			{showExternalModeSelect && (
				<div className="ext-mode-select" data-mode-tone={externalModeTone} title={`${activeExternalModeInfo?.description ?? "ACP モード"}（Shift+Tab で切替）`}>
					<Select
						aria-label="ACP モード"
						value={effectiveExternalMode ?? ""}
						disabled={disabled}
						onChange={onChangeExternalMode}
					>
						{availableExternalModes.map((entry) => (
							<option key={entry.id} value={entry.id}>
								{entry.name}
							</option>
						))}
					</Select>
				</div>
			)}
			{showApprovalModeChip && (
				<Tooltip label={approvalMeta.tooltip} placement="top">
					<button
						type="button"
						className={`composer-chip ext-approval-mode-chip is-${effectiveApprovalMode}`}
						disabled={disabled}
						aria-pressed={effectiveApprovalMode !== "ask"}
						onClick={() => onChangeApprovalMode(approvalMeta.next)}
					>
						<span>{approvalMeta.label}</span>
					</button>
				</Tooltip>
			)}
		</div>
	);
}
