import { useEffect, useRef } from "react";
import { FileIcon } from "./files/FileIcon.tsx";
import { Icon } from "./Icon.tsx";
import { type MentionFileEntry, splitRelativePath } from "./mention.ts";
import { usePickerPlacement } from "./picker-placement.ts";
import "./MentionPicker.css";

export function MentionPicker({
	id,
	entries,
	activeIndex,
	loading,
	query,
	below = false,
	onActive,
	onChoose,
}: {
	id: string;
	entries: readonly MentionFileEntry[];
	activeIndex: number;
	loading: boolean;
	query: string;
	below?: boolean;
	onActive: (index: number) => void;
	onChoose: (entry: MentionFileEntry) => void;
}) {
	const panel = useRef<HTMLDivElement>(null);
	const placement = usePickerPlacement(panel, below, 280);
	const list = useRef<HTMLDivElement>(null);
	useEffect(() => {
		list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
	}, [activeIndex, entries]);

	return (
		<div
			ref={panel}
			className={`mention-picker${placement.below ? " is-below" : ""}`}
			style={{ maxHeight: placement.maxHeight, ...(placement.below ? { top: "calc(100% + 6px)", bottom: "auto" } : {}) }}
			role="listbox"
			id={id}
			aria-label="ファイル・フォルダーを参照"
			aria-busy={loading}
		>
			<div className="mention-picker-header">
				<span>ファイル参照</span>
				{query && <code>@{query}</code>}
			</div>
			<div ref={list} className="mention-picker-options">
				{loading && entries.length === 0 ? (
					<div className="shimmer-stack mention-picker-skeleton" aria-hidden="true">
						<span className="shimmer-line" style={{ width: "64%" }} />
						<span className="shimmer-line" style={{ width: "82%" }} />
						<span className="shimmer-line" style={{ width: "52%" }} />
					</div>
				) : entries.length === 0 ? (
					<p className="mention-picker-empty">一致するファイルはありません。</p>
				) : (
					entries.map((entry, index) => {
						const { name, dir } = splitRelativePath(entry.path);
						const selected = index === activeIndex;
						return (
							<button
								key={entry.path}
								id={`${id}-${index}`}
								type="button"
								role="option"
								className="mention-picker-option"
								aria-selected={selected}
								disabled={loading}
								onMouseDown={(event) => event.preventDefault()}
								onPointerMove={() => onActive(index)}
								onClick={() => onChoose(entry)}
							>
								<span className="mention-picker-icon" aria-hidden="true">
									{entry.kind === "directory" ? <Icon name="folder" size="inline" /> : <FileIcon name={entry.name} />}
								</span>
								<span className="mention-picker-name">{name}</span>
								{dir && <span className="mention-picker-dir">{dir}</span>}
							</button>
						);
					})
				)}
			</div>
		</div>
	);
}
