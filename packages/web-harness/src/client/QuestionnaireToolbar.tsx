import { useState } from "react";
import { Icon } from "./Icon.tsx";
import type { DetectedQuestionnaire, QuestionnaireOption } from "./questionnaire.ts";
import "./QuestionnaireToolbar.css";

export function QuestionnaireToolbar({
	questionnaire,
	disabled,
	onSubmit,
	onDismiss,
}: {
	questionnaire: DetectedQuestionnaire;
	disabled: boolean;
	onSubmit: (reply: string) => void;
	onDismiss: () => void;
}) {
	const [collapsed, setCollapsed] = useState(false);
	const [custom, setCustom] = useState("");

	function choose(option: QuestionnaireOption) {
		if (disabled) return;
		const reply = option.description ? `${option.key}. ${option.label}` : `${option.key}. ${option.label}`;
		onSubmit(reply);
	}

	return (
		<section
			className={`composer-questionnaire-toolbar${collapsed ? " is-collapsed" : ""}`}
			aria-label="クイック選択"
		>
			<header className="composer-questionnaire-header">
				<button
					type="button"
					className="composer-questionnaire-toggle"
					aria-expanded={!collapsed}
					onClick={() => setCollapsed((value) => !value)}
				>
					<Icon name={collapsed ? "chevronRight" : "chevronDown"} size="inline" />
					<span className="composer-questionnaire-prompt">{questionnaire.prompt}</span>
					<span className="composer-questionnaire-count">{questionnaire.options.length}件</span>
				</button>
				<button
					type="button"
					className="composer-questionnaire-dismiss"
					aria-label="選択肢を閉じる"
					title="選択肢を閉じる"
					onClick={onDismiss}
				>
					<Icon name="close" size="inline" />
				</button>
			</header>
			{!collapsed && (
				<div className="composer-questionnaire-body">
					<div className="composer-questionnaire-options" role="list">
						{questionnaire.options.map((option) => (
							<button
								key={`${option.key}:${option.label}`}
								type="button"
								className="composer-questionnaire-option"
								disabled={disabled}
								onClick={() => choose(option)}
							>
								<kbd className="composer-questionnaire-key">{option.key}</kbd>
								<span className="composer-questionnaire-copy">
									<strong>{option.label}</strong>
									{option.description && <small>{option.description}</small>}
								</span>
							</button>
						))}
					</div>
					<form
						className="composer-questionnaire-custom"
						onSubmit={(event) => {
							event.preventDefault();
							const trimmed = custom.trim();
							if (!trimmed || disabled) return;
							setCustom("");
							onSubmit(trimmed);
						}}
					>
						<input
							type="text"
							value={custom}
							disabled={disabled}
							aria-label="その他の回答を入力"
							placeholder="その他の回答を入力…"
							onChange={(event) => setCustom(event.target.value)}
						/>
						<button type="submit" disabled={disabled || !custom.trim()}>
							送信
						</button>
					</form>
				</div>
			)}
		</section>
	);
}
