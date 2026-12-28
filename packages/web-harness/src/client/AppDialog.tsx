import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import styles from "./AppDialog.module.css";

export interface AppConfirmOptions {
	title: string;
	message: string;
	confirmLabel?: string;
	cancelLabel?: string;
	tone?: "default" | "danger";
}

export interface AppPromptOptions {
	title: string;
	message?: string;
	label?: string;
	defaultValue?: string;
	placeholder?: string;
	confirmLabel?: string;
	cancelLabel?: string;
}

export interface AppAlertOptions {
	title: string;
	message: string;
	confirmLabel?: string;
}

type DialogEntry =
	| { id: number; kind: "confirm"; options: AppConfirmOptions; resolve: (value: boolean) => void }
	| { id: number; kind: "prompt"; options: AppPromptOptions; resolve: (value: string | null) => void }
	| { id: number; kind: "alert"; options: AppAlertOptions; resolve: () => void };

let nextDialogId = 1;
const queue: DialogEntry[] = [];
let activeEntry: DialogEntry | undefined;
let previousFocusElement: HTMLElement | null = null;
const listeners = new Set<() => void>();

function notify(): void {
	for (const listener of listeners) listener();
}

function enqueue(entry: DialogEntry): void {
	if (!activeEntry) {
		if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
			previousFocusElement = document.activeElement;
		}
		activeEntry = entry;
	} else {
		queue.push(entry);
	}
	notify();
}

function settleActive(entry: DialogEntry, result: boolean | string | null | undefined): void {
	if (activeEntry?.id !== entry.id) return;
	activeEntry = queue.shift();
	notify();
	if (entry.kind === "confirm") entry.resolve(result === true);
	else if (entry.kind === "prompt") entry.resolve(typeof result === "string" ? result : null);
	else entry.resolve();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function getSnapshot(): DialogEntry | undefined {
	return activeEntry;
}

export function appConfirm(options: AppConfirmOptions): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		enqueue({ id: nextDialogId++, kind: "confirm", options, resolve });
	});
}

export function appPrompt(options: AppPromptOptions): Promise<string | null> {
	return new Promise<string | null>((resolve) => {
		enqueue({ id: nextDialogId++, kind: "prompt", options, resolve });
	});
}

export function appAlert(options: AppAlertOptions): Promise<void> {
	return new Promise<void>((resolve) => {
		enqueue({ id: nextDialogId++, kind: "alert", options, resolve });
	});
}

export function AppDialogHost() {
	const entry = useSyncExternalStore(subscribe, getSnapshot, () => undefined);
	const [promptDraft, setPromptDraft] = useState<{ entryId: number; value: string }>();
	const dialogRef = useRef<HTMLDialogElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const confirmRef = useRef<HTMLButtonElement>(null);
	const titleId = useId();
	const messageId = useId();
	const promptValue =
		entry?.kind === "prompt"
			? promptDraft?.entryId === entry.id
				? promptDraft.value
				: (entry.options.defaultValue ?? "")
			: "";

	useEffect(() => {
		if (!entry) {
			const previous = previousFocusElement;
			previousFocusElement = null;
			if (previous?.isConnected) previous.focus({ preventScroll: true });
		}
	}, [entry]);

	useLayoutEffect(() => {
		const dialog = dialogRef.current;
		if (!entry || !dialog) return;
		if (typeof dialog.showModal === "function") {
			if (!dialog.open) dialog.showModal();
		} else {
			dialog.setAttribute("open", "");
			dialog.setAttribute("data-fallback-open", "true");
		}
		if (entry.kind === "prompt") {
			inputRef.current?.focus();
			inputRef.current?.select();
		} else if (entry.kind === "confirm" && entry.options.tone === "danger") {
			cancelRef.current?.focus();
		} else {
			confirmRef.current?.focus();
		}
		return () => {
			if (typeof dialog.close === "function" && dialog.open) dialog.close();
			else {
				dialog.removeAttribute("open");
				dialog.removeAttribute("data-fallback-open");
			}
		};
	}, [entry]);

	if (!entry) return null;

	const hasShowModal = typeof HTMLDialogElement !== "undefined" && typeof HTMLDialogElement.prototype.showModal === "function";
	const handleCancel = () => {
		if (entry.kind === "confirm") settleActive(entry, false);
		else if (entry.kind === "prompt") settleActive(entry, null);
		else settleActive(entry, undefined);
	};
	const handleConfirm = () => {
		if (entry.kind === "confirm") settleActive(entry, true);
		else if (entry.kind === "prompt") settleActive(entry, promptValue);
		else settleActive(entry, undefined);
	};

	const isDanger = entry.kind === "confirm" && entry.options.tone === "danger";
	const confirmLabel =
		entry.options.confirmLabel ?? (entry.kind === "confirm" ? (isDanger ? "実行" : "OK") : entry.kind === "prompt" ? "OK" : "閉じる");
	const cancelLabel = entry.kind === "alert" ? undefined : (entry.options.cancelLabel ?? "キャンセル");
	const message = entry.options.message;

	const dialogNode = (
		<dialog
			ref={dialogRef}
			open={hasShowModal ? undefined : true}
			data-fallback-open={hasShowModal ? undefined : "true"}
			className={`${styles.dialog} motion-dialog`}
			aria-modal="true"
			aria-labelledby={titleId}
			aria-describedby={message ? messageId : undefined}
			onCancel={(event) => {
				event.preventDefault();
				handleCancel();
			}}
			onClick={(event) => {
				if (event.target === event.currentTarget) handleCancel();
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					handleCancel();
				}
			}}
		>
			<form
				className={styles.form}
				onSubmit={(event) => {
					event.preventDefault();
					handleConfirm();
				}}
			>
				<h2 id={titleId} className={styles.title}>
					{entry.options.title}
				</h2>
				{message && (
					<p id={messageId} className={styles.message}>
						{message}
					</p>
				)}
				{entry.kind === "prompt" && (
					<label className={styles.field}>
						{entry.options.label && <span>{entry.options.label}</span>}
						<input
							ref={inputRef}
							className={styles.input}
							type="text"
							value={promptValue}
							placeholder={entry.options.placeholder}
							onChange={(event) => setPromptDraft({ entryId: entry.id, value: event.target.value })}
						/>
					</label>
				)}
				<div className={styles.actions}>
					{cancelLabel && (
						<button
							ref={cancelRef}
							type="button"
							className={`${styles.button} ${styles.cancelButton}`}
							onClick={handleCancel}
						>
							{cancelLabel}
						</button>
					)}
					<button
						ref={confirmRef}
						type="submit"
						className={`${styles.button} ${isDanger ? styles.dangerButton : styles.confirmButton}`}
					>
						{confirmLabel}
					</button>
				</div>
			</form>
		</dialog>
	);

	if (!hasShowModal) {
		return (
			<div
				className={styles.backdropFallback}
				onClick={(event) => {
					if (event.target === event.currentTarget) handleCancel();
				}}
			>
				{dialogNode}
			</div>
		);
	}

	return dialogNode;
}
