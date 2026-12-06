import { useLayoutEffect, useRef } from "react";
import { Icon, type IconName } from "./Icon.tsx";
import { MotionItems, Presence, useLayoutMotion } from "./Motion.tsx";
import { usePickerPlacement } from "./picker-placement.ts";
import type { ComposerCommandEntry } from "./slash-command.ts";
import "./CommandPicker.css";

function commandIcon(command: string): IconName {
	if (command === "/plan") return "list";
	if (command === "/split") return "split";
	if (command === "/pr") return "gitPr";
	if (command === "/hyakki") return "graph";
	if (command === "/canvas") return "dock";
	if (command === "/chat") return "chat";
	if (command === "/goal") return "gauge";
	if (command.startsWith("new:")) return "plus";
	if (command.startsWith("session:")) return "chat";
	return "sparkles";
}

function commandArgHint(command: string, syntax?: string): string | undefined {
	if (!syntax) return undefined;
	if (syntax.startsWith(`${command} `)) return syntax.slice(command.length + 1).trim() || undefined;
	return undefined;
}

export function CommandPicker({ id, commands, activeIndex, onActive, onChoose, below = false, label = "スラッシュコマンド", disabled = false }: {
	id: string;
	commands: readonly ComposerCommandEntry[];
	activeIndex: number;
	onActive: (index: number) => void;
	onChoose: (command: string) => void;
	below?: boolean;
	label?: string;
	disabled?: boolean;
}) {
	const panel = useRef<HTMLDivElement>(null);
	useLayoutMotion(panel, commands, true, true);
	const placement = usePickerPlacement(panel, below, 342);
	useLayoutEffect(() => {
		const list = panel.current?.querySelector<HTMLElement>(".command-picker-options");
		const active = list?.querySelector<HTMLElement>('[aria-selected="true"]');
		if (!list || !active) return;
		const bounds = list.getBoundingClientRect();
		const option = active.getBoundingClientRect();
		if (option.bottom > bounds.bottom) list.scrollTop += option.bottom - bounds.bottom;
		else if (option.top < bounds.top) list.scrollTop -= bounds.top - option.top;
	}, [activeIndex]);

	const sectionTitle = label === "スラッシュコマンド" ? "コマンド" : label;
	const isWide = commands.some((entry) => Boolean(entry.label));

	return <div ref={panel} className={`command-picker${placement.below ? " is-below" : ""}`} style={{ maxHeight: placement.maxHeight }} data-wide={isWide ? "true" : undefined}>
		<div id={id} role="listbox" aria-label={label} aria-busy={disabled} className="command-picker-options">
			{commands.length > 0 && <div className="command-picker-section-title" aria-hidden="true">{sectionTitle}</div>}
			<MotionItems items={commands} itemKey={(entry) => entry.command}>{(entry) => {
				const index = commands.indexOf(entry);
				const argHint = entry.label ? undefined : commandArgHint(entry.command, entry.syntax);
				const hasDescription = Boolean(entry.description);
				const safeClass = entry.command.startsWith("/") ? entry.command.slice(1).replace(/[^a-zA-Z0-9_-]/g, "-") : "";
				return <button
					id={index >= 0 ? `${id}-${index}` : undefined}
					key={entry.command}
					type="button"
					role="option"
					aria-selected={index === activeIndex}
					disabled={disabled}
					tabIndex={-1}
					data-has-description={hasDescription ? "true" : undefined}
					className={`command-picker-option${safeClass ? ` command-${safeClass}` : ""}`}
					onPointerMove={() => { if (!disabled && index >= 0) onActive(index); }}
					onMouseDown={(event) => event.preventDefault()}
					onClick={() => onChoose(entry.command)}
				>
					<span className="command-picker-icon" aria-hidden="true"><Icon name={commandIcon(entry.command)} size="inline" /></span>
					<span className="command-picker-copy">
						<span className="command-picker-row-head">
							<span className="command-picker-main">
								<span className="command-picker-title">{entry.label ?? entry.command}</span>
								{argHint && <span className="command-picker-arg"> {argHint}</span>}
							</span>
							{entry.badge && <span className="command-picker-badge">{entry.badge}</span>}
						</span>
						{hasDescription && <span className="command-picker-description" title={entry.description}>{entry.description}</span>}
					</span>
				</button>;
			}}</MotionItems>
			<Presence show={commands.length === 0}><div className="command-picker-empty" role="status">コマンドが見つかりません</div></Presence>
		</div>
	</div>;
}
