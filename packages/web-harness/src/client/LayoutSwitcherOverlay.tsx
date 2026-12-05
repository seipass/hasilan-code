import { type KeyboardEvent as ReactKeyboardEvent, useLayoutEffect, useRef, useState } from "react";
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

	const tiles = useRef<(HTMLButtonElement | null)[]>([]);

	useLayoutEffect(() => {
		if (!open) return;
		const previous = document.activeElement;
		return () => {
			if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
		};
	}, [open]);

	useLayoutEffect(() => {
		if (open) tiles.current[initialIndex]?.focus();
	}, [open, initialIndex]);

	function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onClose();
			return;
		}

		const focused = tiles.current.findIndex((tile) => tile === document.activeElement);
		const index = focused < 0 ? initialIndex : focused;
		let next: number;
		switch (event.key) {
			case "Home": next = 0; break;
			case "End": next = options.length - 1; break;
			case "ArrowLeft":
			case "ArrowUp": next = index - 1; break;
			case "ArrowRight":
			case "ArrowDown": next = index + 1; break;
			case "Tab": next = index + (event.shiftKey ? -1 : 1); break;
			default: return; // Buttons handle Enter and Space through their native click behavior.
		}
		event.preventDefault();
		event.stopPropagation();
		const tile = tiles.current[(next + options.length) % options.length];
		tile?.focus({ preventScroll: true });
		tile?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}

	if (!open) return null;

	return (
		<div className="layout-switcher-overlay" role="dialog" aria-modal="true" aria-label="レイアウトを切り替え" onKeyDown={onKeyDown}>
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
							ref={(element) => { tiles.current[index] = element; }}
							onFocus={() => setActiveIndex(index)}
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
