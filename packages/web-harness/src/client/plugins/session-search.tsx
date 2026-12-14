import { type RefObject, useEffect } from "react";
import { api } from "../api.ts";

export interface SessionBodyMatch {
	readonly sessionId: string;
	readonly snippet: string;
	readonly role: string;
}

export function SessionSearchInput({
	query,
	onQueryChange,
	onBodyMatchesChange,
	inputRef,
}: {
	query: string;
	onQueryChange: (next: string) => void;
	onBodyMatchesChange: (matches: SessionBodyMatch[]) => void;
	inputRef?: RefObject<HTMLInputElement | null>;
}) {
	useEffect(() => {
		const trimmed = query.trim();
		if (trimmed.length < 2) {
			onBodyMatchesChange([]);
			return;
		}
		const controller = new AbortController();
		const timer = window.setTimeout(() => {
			void api<SessionBodyMatch[]>(`/api/sessions/search?q=${encodeURIComponent(trimmed)}`, {
				signal: controller.signal,
			})
				.then((value) => {
					if (!controller.signal.aborted) onBodyMatchesChange(value);
				})
				.catch(() => {
					if (!controller.signal.aborted) onBodyMatchesChange([]);
				});
		}, 250);
		return () => {
			window.clearTimeout(timer);
			controller.abort();
		};
	}, [query, onBodyMatchesChange]);

	return (
		<label className="history-search">
			<span className="sr-only">会話を検索</span>
			<input
				ref={inputRef}
				value={query}
				onChange={(event) => onQueryChange(event.target.value)}
				placeholder="会話を検索"
			/>
			<kbd>⌘ / Ctrl K</kbd>
		</label>
	);
}
