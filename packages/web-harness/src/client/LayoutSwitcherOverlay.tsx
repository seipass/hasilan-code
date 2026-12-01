import { useEffect, useState } from "react";
import "./LayoutSwitcherOverlay.css";

export type WorkbenchLayoutPreset = "focus" | "standard" | "editor" | "team" | "canvas";

export interface LayoutPresetOption {
	id: WorkbenchLayoutPreset;
	label: string;
	hint: string;
	disabled?: boolean;
}

export function LayoutSwitcherOverlay({
	open,
	current,
	canvasEnabled,
	onSelect,
	onClose,
}: {
	open: boolean;
	current: WorkbenchLayoutPreset;
	canvasEnabled: boolean;
	onSelect: (preset: WorkbenchLayoutPreset) => void;
	onClose: () => void;
}) {
	const options: LayoutPresetOption[] = [
		{ id: "focus", label: "集中", hint: "チャットのみ" },
		{ id: "standard", label: "標準", hint: "履歴 + チャット" },
		{ id: "editor", label: "エディタ", hint: "チャット + ファイル" },
		{ id: "team", label: "チーム", hint: "チャット + チーム" },
		...(canvasEnabled ? [{ id: "canvas" as const, label: "キャンバス", hint: "設計ビュー" }] : []),
	];
	const initialIndex = Math.max(0, options.findIndex((entry) => entry.id === current));
	const [activeIndex, setActiveIndex] = useState(initialIndex);

	useEffect(() => {
		if (!open) return;
		setActiveIndex(Math.max(0, options.findIndex((entry) => entry.id === current)));
	}, [open, current]);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				onClose();
				return;
			}
			if (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === "Tab") {
				event.preventDefault();
				setActiveIndex((index) => (index + (event.shiftKey ? -1 : 1) + options.length) % options.length);
				return;
			}
			if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
				event.preventDefault();
				setActiveIndex((index) => (index - 1 + options.length) % options.length);
				return;
			}
			if (event.key === "Enter") {
				event.preventDefault();
				const chosen = options[activeIndex];
				if (chosen) onSelect(chosen.id);
				onClose();
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [open, activeIndex, options, onSelect, onClose]);

	if (!open) return null;

	return (
		<div className="layout-switcher-overlay" role="dialog" aria-modal="true" aria-label="レイアウトを切り替え">
			<div className="layout-switcher-overlay__backdrop" onClick={onClose} />
			<div className="layout-switcher-overlay__container">
				{options.map((option, index) => {
					const selected = index === activeIndex;
					return (
						<button
							key={option.id}
							type="button"
							className={`layout-switcher-overlay__tile${selected ? " is-selected" : ""}`}
							aria-pressed={option.id === current}
							onPointerEnter={() => setActiveIndex(index)}
							onClick={() => {
								onSelect(option.id);
								onClose();
							}}
						>
							<span className={`layout-preview-icon is-${option.id}`} aria-hidden="true">
								<span className="layout-preview-icon__sidebar" />
								<span className="layout-preview-icon__main" />
								<span className="layout-preview-icon__right" />
							</span>
							<span className="layout-switcher-overlay__label">{option.label}</span>
							<span className="layout-switcher-overlay__hint">{option.hint}</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}
