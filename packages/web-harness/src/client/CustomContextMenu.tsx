import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { appAlert } from "./AppDialog.tsx";
import styles from "./CustomContextMenu.module.css";

export interface CustomContextMenuProps {
	onNewConversation: () => void;
	onOpenSettings: () => void;
	onFindInConversation: () => void;
	canFindInConversation: boolean;
}

type EditableKind = "none" | "text-control" | "contenteditable";

interface MenuSnapshot {
	x: number;
	y: number;
	target: Element;
	editableKind: EditableKind;
	textControl?: HTMLInputElement | HTMLTextAreaElement;
	editableRoot?: HTMLElement;
	canEdit: boolean;
	isPassword: boolean;
	selectionStart: number | null;
	selectionEnd: number | null;
	selectedText: string;
	savedRange: Range | null;
	linkHref?: string;
	linkCanOpen: boolean;
}

interface MenuItem {
	id: string;
	label: string;
	onSelect: () => void;
}

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "url", "tel", "email", "password", "number"]);

function isTextInput(element: Element): element is HTMLInputElement {
	return element instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(element.type.toLowerCase());
}

function readInputSelection(element: HTMLInputElement | HTMLTextAreaElement): {
	start: number | null;
	end: number | null;
	text: string;
} {
	try {
		const start = element.selectionStart;
		const end = element.selectionEnd;
		if (start === null || end === null || start === end) return { start, end, text: "" };
		return { start, end, text: element.value.slice(start, end) };
	} catch {
		return { start: null, end: null, text: "" };
	}
}

function replaceTextControlRange(
	element: HTMLInputElement | HTMLTextAreaElement,
	start: number,
	end: number,
	replacement: string,
): void {
	const nextValue = `${element.value.slice(0, start)}${replacement}${element.value.slice(end)}`;
	const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
	if (setter) setter.call(element, nextValue);
	else element.value = nextValue;
	const caret = start + replacement.length;
	try {
		element.setSelectionRange(caret, caret);
	} catch {
		/* Some input types (e.g. email/number) do not support selection ranges. */
	}
	element.dispatchEvent(new Event("input", { bubbles: true }));
}

function isSafeHttpUrl(href: string): boolean {
	try {
		const parsed = new URL(href);
		return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password;
	} catch {
		return false;
	}
}

async function copyText(text: string): Promise<void> {
	if (!text) return;
	if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
		try {
			await navigator.clipboard.writeText(text);
			return;
		} catch {
			/* Fall through to execCommand fallback below. */
		}
	}
	const textarea = document.createElement("textarea");
	textarea.value = text;
	textarea.style.position = "fixed";
	textarea.style.opacity = "0";
	document.body.appendChild(textarea);
	textarea.select();
	try {
		document.execCommand("copy");
	} catch {
		/* Clipboard API unavailable. */
	} finally {
		textarea.remove();
	}
}

function captureSnapshot(event: MouseEvent): MenuSnapshot {
	const target = event.target instanceof Element ? event.target : document.body;
	let editableKind: EditableKind = "none";
	let textControl: HTMLInputElement | HTMLTextAreaElement | undefined;
	let editableRoot: HTMLElement | undefined;
	let canEdit = false;
	let isPassword = false;
	let selectionStart: number | null = null;
	let selectionEnd: number | null = null;
	let selectedText = "";
	let savedRange: Range | null = null;

	if (isTextInput(target) || target instanceof HTMLTextAreaElement) {
		editableKind = "text-control";
		textControl = target;
		canEdit = !target.disabled && !target.readOnly;
		isPassword = target instanceof HTMLInputElement && target.type.toLowerCase() === "password";
		const sel = readInputSelection(target);
		selectionStart = sel.start;
		selectionEnd = sel.end;
		selectedText = isPassword ? "" : sel.text;
	} else {
		const editableMatch = target.closest<HTMLElement>(
			'[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], .cm-content',
		);
		if (editableMatch) {
			editableKind = "contenteditable";
			editableRoot = editableMatch;
			canEdit = editableMatch.getAttribute("contenteditable") !== "false";
		}
		const selection = window.getSelection();
		if (selection && selection.rangeCount > 0) {
			selectedText = selection.toString();
			savedRange = selection.getRangeAt(0).cloneRange();
		}
	}

	const anchor = target.closest("a[href]");
	const linkHref = anchor instanceof HTMLAnchorElement ? anchor.href : undefined;
	const linkCanOpen = linkHref ? isSafeHttpUrl(linkHref) : false;

	return {
		x: event.clientX,
		y: event.clientY,
		target,
		editableKind,
		textControl,
		editableRoot,
		canEdit,
		isPassword,
		selectionStart,
		selectionEnd,
		selectedText,
		savedRange,
		linkHref,
		linkCanOpen,
	};
}

export function CustomContextMenu({
	onNewConversation,
	onOpenSettings,
	onFindInConversation,
	canFindInConversation,
}: CustomContextMenuProps) {
	const [menu, setMenu] = useState<MenuSnapshot>();
	const menuRef = useRef<HTMLDivElement>(null);
	const close = useCallback(() => setMenu(undefined), []);

	useEffect(() => {
		const onContextMenu = (event: MouseEvent) => {
			if (event.defaultPrevented) return;
			event.preventDefault();
			setMenu(captureSnapshot(event));
		};
		document.addEventListener("contextmenu", onContextMenu);
		return () => document.removeEventListener("contextmenu", onContextMenu);
	}, []);

	useLayoutEffect(() => {
		const element = menuRef.current;
		if (!menu || !element) return;
		const bounds = element.getBoundingClientRect();
		element.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - bounds.width - 8))}px`;
		element.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - bounds.height - 8))}px`;
		element.querySelector<HTMLButtonElement>("button")?.focus();
	}, [menu]);

	useEffect(() => {
		if (!menu) return;
		const onPointerDown = (event: PointerEvent) => {
			if (event.target instanceof Node && !menuRef.current?.contains(event.target)) close();
		};
		const onDismiss = () => close();
		const onWindowKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				close();
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		window.addEventListener("keydown", onWindowKeyDown, true);
		window.addEventListener("resize", onDismiss);
		window.addEventListener("scroll", onDismiss, true);
		window.addEventListener("blur", onDismiss);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("keydown", onWindowKeyDown, true);
			window.removeEventListener("resize", onDismiss);
			window.removeEventListener("scroll", onDismiss, true);
			window.removeEventListener("blur", onDismiss);
		};
	}, [menu, close]);

	if (!menu) return null;

	const restoreSelection = () => {
		if (menu.editableKind === "text-control" && menu.textControl?.isConnected) {
			menu.textControl.focus();
			if (menu.selectionStart !== null && menu.selectionEnd !== null) {
				try {
					menu.textControl.setSelectionRange(menu.selectionStart, menu.selectionEnd);
				} catch {
					/* Ignore input types without range selection. */
				}
			}
			return;
		}
		if (menu.editableKind === "contenteditable" && menu.editableRoot?.isConnected) {
			menu.editableRoot.focus();
			if (menu.savedRange) {
				const selection = window.getSelection();
				selection?.removeAllRanges();
				selection?.addRange(menu.savedRange);
			}
		}
	};

	const runCut = () => {
		const snapshot = menu;
		close();
		void (async () => {
			await copyText(snapshot.selectedText);
			if (snapshot.editableKind === "text-control" && snapshot.textControl?.isConnected) {
				const el = snapshot.textControl;
				const start = snapshot.selectionStart ?? 0;
				const end = snapshot.selectionEnd ?? el.value.length;
				el.focus();
				replaceTextControlRange(el, start, end, "");
				return;
			}
			if (snapshot.editableKind === "contenteditable" && snapshot.editableRoot?.isConnected) {
				snapshot.editableRoot.focus();
				if (snapshot.savedRange) {
					const selection = window.getSelection();
					selection?.removeAllRanges();
					selection?.addRange(snapshot.savedRange);
				}
				try {
					document.execCommand("delete");
				} catch {
					/* execCommand may be unavailable in restricted environments. */
				}
			}
		})();
	};

	const runCopy = () => {
		const text = menu.selectedText;
		close();
		void copyText(text);
	};

	const runPaste = () => {
		const snapshot = menu;
		close();
		void (async () => {
			if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
				await appAlert({
					title: "貼り付けできませんでした",
					message: "この環境ではクリップボードの読み取りが利用できません。キーボードの Ctrl+V / Cmd+V を使用してください。",
				});
				return;
			}
			let text: string;
			try {
				text = await navigator.clipboard.readText();
			} catch {
				await appAlert({
					title: "貼り付けできませんでした",
					message: "クリップボードへのアクセスが許可されていません。キーボードの Ctrl+V / Cmd+V を使用してください。",
				});
				return;
			}
			if (snapshot.editableKind === "text-control" && snapshot.textControl?.isConnected) {
				const el = snapshot.textControl;
				const start = snapshot.selectionStart ?? el.value.length;
				const end = snapshot.selectionEnd ?? el.value.length;
				el.focus();
				replaceTextControlRange(el, start, end, text);
				return;
			}
			if (snapshot.editableKind === "contenteditable" && snapshot.editableRoot?.isConnected) {
				snapshot.editableRoot.focus();
				if (snapshot.savedRange) {
					const selection = window.getSelection();
					selection?.removeAllRanges();
					selection?.addRange(snapshot.savedRange);
				}
				try {
					document.execCommand("insertText", false, text);
				} catch {
					/* execCommand may be unavailable in restricted environments. */
				}
			}
		})();
	};

	const runSelectAll = () => {
		const snapshot = menu;
		close();
		if (snapshot.editableKind === "text-control" && snapshot.textControl?.isConnected) {
			snapshot.textControl.focus();
			snapshot.textControl.select();
			return;
		}
		if (snapshot.editableKind === "contenteditable" && snapshot.editableRoot?.isConnected) {
			snapshot.editableRoot.focus();
			window.getSelection()?.selectAllChildren(snapshot.editableRoot);
			return;
		}
		restoreSelection();
		const readableContainer =
			snapshot.target.closest("main, article, [role='log'], [role='dialog']") ?? document.body;
		window.getSelection()?.selectAllChildren(readableContainer);
	};

	const editGroup: MenuItem[] = [];
	const hasSelection = menu.selectedText.length > 0;
	if (menu.canEdit && hasSelection && !menu.isPassword) {
		editGroup.push({ id: "cut", label: "切り取り", onSelect: runCut });
	}
	if (hasSelection && !menu.isPassword) {
		editGroup.push({ id: "copy", label: "コピー", onSelect: runCopy });
	}
	if (menu.canEdit) {
		editGroup.push({ id: "paste", label: "貼り付け", onSelect: runPaste });
	}
	if (menu.editableKind !== "none" || document.body.contains(menu.target)) {
		editGroup.push({ id: "select-all", label: "すべて選択", onSelect: runSelectAll });
	}

	const linkGroup: MenuItem[] = [];
	if (menu.linkHref) {
		const href = menu.linkHref;
		linkGroup.push({
			id: "copy-link",
			label: "リンクをコピー",
			onSelect: () => {
				close();
				void copyText(href);
			},
		});
		if (menu.linkCanOpen) {
			linkGroup.push({
				id: "open-link",
				label: "新しいタブで開く",
				onSelect: () => {
					close();
					window.open(href, "_blank", "noopener,noreferrer");
				},
			});
		}
	}

	const workbenchGroup: MenuItem[] = [
		{
			id: "new-conversation",
			label: "新しい会話",
			onSelect: () => {
				close();
				onNewConversation();
			},
		},
		...(canFindInConversation
			? [
					{
						id: "find-in-conversation",
						label: "会話内を検索",
						onSelect: () => {
							close();
							onFindInConversation();
						},
					},
				]
			: []),
		{
			id: "settings",
			label: "設定",
			onSelect: () => {
				close();
				onOpenSettings();
			},
		},
	];

	const groups = [editGroup, linkGroup, workbenchGroup].filter((group) => group.length > 0);

	return (
		<div
			ref={menuRef}
			className={styles.menu}
			role="menu"
			aria-label="操作メニュー"
			style={{ left: menu.x, top: menu.y }}
			onContextMenu={(event) => {
				event.preventDefault();
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape" || event.key === "Tab") {
					event.stopPropagation();
					if (event.key === "Escape") event.preventDefault();
					close();
					return;
				}
				if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
				event.preventDefault();
				event.stopPropagation();
				const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
				const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
				const nextIndex =
					event.key === "Home"
						? 0
						: event.key === "End"
							? buttons.length - 1
							: (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
				buttons[nextIndex]?.focus();
			}}
		>
			{groups.map((group, groupIndex) => (
				<Fragment key={group[0].id}>
					{groupIndex > 0 && <hr className={styles.separator} role="separator" />}
					{group.map((item) => (
						<button
							key={item.id}
							type="button"
							role="menuitem"
							className={styles.item}
							onClick={item.onSelect}
						>
							{item.label}
						</button>
					))}
				</Fragment>
			))}
		</div>
	);
}
