import { ipcRenderer } from "electron";
import { browserPreviewStyles } from "../../../packages/web-harness/src/shared/browser-adjustments.ts";

type Mode = "element" | "text" | "region";
type MarkerRect = { x: number; y: number; width: number; height: number };
type InlineStyle = { value: string; priority: string };
type PreviewStyle = { property: string; original: InlineStyle; applied: InlineStyle };
let mode: Mode | undefined;
let start: { x: number; y: number } | undefined;
let marker: HTMLDivElement | undefined;
let markerLabel: HTMLDivElement | undefined;
let markerBounds: (() => MarkerRect | undefined) | undefined;
let markerFrame: number | undefined;
let suppressClick = false;
let inspecting = false;
let textAnchor: Range | null = null;
let selected: { element: HTMLElement | SVGElement; id: number; url: string; preview: PreviewStyle[] } | undefined;
let selectionId = 0;
function resetStyles(): void {
	if (!selected) return;
	const {
		element: { style },
		preview,
	} = selected;
	for (const { property, original, applied } of preview) {
		if (
			style.getPropertyValue(property) === applied.value &&
			style.getPropertyPriority(property) === applied.priority
		)
			style.setProperty(property, original.value, original.priority);
	}
	selected.preview = [];
}

function clear(): void {
	resetStyles();
	selected = undefined;
	mode = undefined;
	inspecting = false;
	textAnchor = null;
	start = undefined;
	markerBounds = undefined;
	if (markerFrame !== undefined) cancelAnimationFrame(markerFrame);
	markerFrame = undefined;
	marker?.remove();
	marker = undefined;
	markerLabel?.remove();
	markerLabel = undefined;
}

function describeTarget(element: Element): string {
	let label = element.localName;
	if (element.id) label += `#${element.id}`;
	else if (typeof element.className === "string" && element.className.trim()) {
		const classes = element.className.trim().split(/\s+/).slice(0, 2).join(".");
		if (classes) label += `.${classes}`;
	}
	return label.slice(0, 48);
}

function box(rect: MarkerRect, label?: string): void {
	if (!marker) {
		marker = document.createElement("div");
		Object.assign(marker.style, {
			position: "fixed",
			pointerEvents: "none",
			zIndex: "2147483646",
			outline: "2px solid #3574e2",
			borderRadius: "2px",
			boxSizing: "border-box",
		});
		document.documentElement.append(marker);
	}
	marker.hidden = false;
	marker.style.background = markerBounds ? "transparent" : "rgba(53, 116, 226, 0.14)";
	Object.assign(marker.style, {
		left: `${rect.x}px`,
		top: `${rect.y}px`,
		width: `${rect.width}px`,
		height: `${rect.height}px`,
	});
	if (label && !markerBounds) {
		if (!markerLabel) {
			markerLabel = document.createElement("div");
			Object.assign(markerLabel.style, {
				position: "fixed",
				pointerEvents: "none",
				zIndex: "2147483647",
				padding: "2px 7px",
				borderRadius: "4px",
				background: "#141518",
				color: "#eceef2",
				border: "1px solid rgba(236, 238, 242, 0.16)",
				boxShadow: "0 4px 12px rgba(0, 0, 0, 0.35)",
				fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
				fontSize: "11px",
				lineHeight: "16px",
				whiteSpace: "nowrap",
				maxWidth: "260px",
				overflow: "hidden",
				textOverflow: "ellipsis",
			});
			document.documentElement.append(markerLabel);
		}
		markerLabel.hidden = false;
		markerLabel.textContent = `${label} · ${Math.round(rect.width)}×${Math.round(rect.height)}`;
		const aboveY = rect.y - 24;
		const top = aboveY >= 4 ? aboveY : Math.min(innerHeight - 24, rect.y + rect.height + 4);
		const left = Math.max(4, Math.min(innerWidth - 264, rect.x));
		markerLabel.style.left = `${left}px`;
		markerLabel.style.top = `${Math.max(4, top)}px`;
	} else if (markerLabel) {
		markerLabel.hidden = true;
	}
}

function scheduleMarkerUpdate(): void {
	if (!markerBounds || markerFrame !== undefined) return;
	markerFrame = requestAnimationFrame(() => {
		markerFrame = undefined;
		const rect = markerBounds?.();
		if (rect) {
			box(rect);
			ipcRenderer.sendToHost(
				"hasilan:browser-selection-position",
				selectionId,
				{
					x: rect.x,
					y: rect.y,
					width: rect.width,
					height: rect.height,
				},
				{ width: innerWidth, height: innerHeight },
			);
		} else if (marker) marker.hidden = true;
	});
}

// Scroll events from nested containers do not bubble.
window.addEventListener("scroll", scheduleMarkerUpdate, { capture: true, passive: true });
window.addEventListener("resize", scheduleMarkerUpdate);

function regionBounds(rect: MarkerRect): () => MarkerRect {
	const pageX = scrollX;
	const pageY = scrollY;
	const ancestors: { element: Element; x: number; y: number }[] = [];
	let element = start && document.elementFromPoint(start.x, start.y);
	while (element) {
		if (element !== document.scrollingElement)
			ancestors.push({ element, x: element.scrollLeft, y: element.scrollTop });
		element = element.parentElement;
	}
	return () => {
		let x = rect.x + pageX - scrollX;
		let y = rect.y + pageY - scrollY;
		for (const anchor of ancestors) {
			x += anchor.x - anchor.element.scrollLeft;
			y += anchor.y - anchor.element.scrollTop;
		}
		return { ...rect, x, y };
	};
}

function selector(element: Element): string {
	const parts: string[] = [];
	for (let current: Element | null = element; current && parts.length < 8; current = current.parentElement) {
		let part = current.localName;
		if (current.id) {
			parts.unshift(`#${CSS.escape(current.id)}`);
			break;
		}
		const siblings = current.parentElement
			? [...current.parentElement.children].filter((child) => child.localName === current?.localName)
			: [];
		if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
		parts.unshift(part);
	}
	return parts.join(" > ");
}

function finish(rect: MarkerRect, element?: Element, range?: Range, text?: string): void {
	if (range)
		markerBounds = () =>
			range.startContainer.isConnected && !range.collapsed ? range.getBoundingClientRect() : undefined;
	else if (element)
		markerBounds = () =>
			element.isConnected && element.getClientRects().length ? element.getBoundingClientRect() : undefined;
	else markerBounds = regionBounds(rect);
	box(rect);
	selectionId++;
	if (mode === "element" && (element instanceof HTMLElement || element instanceof SVGElement))
		selected = { element, id: selectionId, url: location.href, preview: [] };
	const style = selected && getComputedStyle(selected.element);
	const inline = selected?.element.style;
	const parent = selected?.element.parentElement;
	ipcRenderer.sendToHost("hasilan:browser-selection", {
		id: selectionId,
		kind: mode,
		url: location.href,
		title: document.title.slice(0, 500),
		viewport: { width: innerWidth, height: innerHeight },
		rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
		selector: element ? selector(element) : undefined,
		label: element
			? (element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 500)
			: undefined,
		text: text?.slice(0, 4000),
		adjustmentId: selected?.id,
		styles: style && Object.fromEntries(Array.from(style, (key) => [key, style.getPropertyValue(key)])),
		inlineStyles: inline && Object.fromEntries(Array.from(inline, (key) => [key, inline.getPropertyValue(key)])),
		tag: selected?.element.localName,
		parentLayout: parent && getComputedStyle(parent).display,
		children: selected?.element.childElementCount,
	});
	mode = undefined;
	inspecting = false;
}

ipcRenderer.on("hasilan:browser-select", (_event, value: unknown) => {
	clear();
	if (value === "inspect") {
		inspecting = true;
		mode = "element";
	}
	if (value === "element" || value === "text" || value === "region") mode = value;
});
ipcRenderer.on("hasilan:browser-clear", clear);
ipcRenderer.on("hasilan:browser-adjustment", (_event, id: unknown, input: unknown) => {
	if (!selected || selected.id !== id || selected.url !== location.href || !selected.element.isConnected) {
		if (selected?.id !== id) return;
		clear();
		ipcRenderer.sendToHost("hasilan:browser-adjustment-stale");
		return;
	}
	const declarations = browserPreviewStyles(input);
	if (
		!declarations ||
		Object.entries(declarations).some(([property, value]) => value !== null && !CSS.supports(property, value))
	)
		return;
	resetStyles();
	if (Object.keys(declarations).length) {
		const { style } = selected.element;
		const readStyle = (property: string): InlineStyle => ({
			value: style.getPropertyValue(property),
			priority: style.getPropertyPriority(property),
		});
		// CSSOM exposes shorthand changes through their individual declarations.
		const originals = new Map(Array.from(style, (property) => [property, readStyle(property)] as const));
		for (const [property, value] of Object.entries(declarations)) {
			if (value === null) style.removeProperty(property);
			else style.setProperty(property, value, "important");
		}
		for (const property of new Set([...originals.keys(), ...Array.from(style)])) {
			const original = originals.get(property) ?? { value: "", priority: "" };
			const applied = readStyle(property);
			if (original.value !== applied.value || original.priority !== applied.priority)
				selected.preview.push({ property, original, applied });
		}
	}
	scheduleMarkerUpdate();
});
let edited = false;
window.addEventListener(
	"input",
	(event) => {
		if (event.isTrusted) edited = true;
	},
	true,
);
ipcRenderer.on("hasilan:browser-suspend", async () => {
	if (edited || mode || document.querySelector("iframe, frame, audio, video, [contenteditable]")) return;
	try {
		const url = location.href;
		const encoded: string | undefined = await ipcRenderer.invoke("hasilan:browser-history-snapshot");
		if (encoded && url === location.href && !edited && !mode)
			ipcRenderer.sendToHost("hasilan:browser-snapshot", encoded, url, scrollX, scrollY);
	} catch {
		/* Leave the live page in place if the snapshot is unavailable. */
	}
});
window.addEventListener(
	"keydown",
	(event) => {
		if (!event.isTrusted) return;
		const mod = event.ctrlKey || event.metaKey;
		const key = event.key.toLowerCase();
		if (mod && key === "l") {
			event.preventDefault();
			event.stopImmediatePropagation();
			ipcRenderer.sendToHost("hasilan:browser-focus-address");
			return;
		}
		if ((mod && key === "r") || event.key === "F5") {
			event.preventDefault();
			event.stopImmediatePropagation();
			ipcRenderer.sendToHost("hasilan:browser-reload");
			return;
		}
		if (mod && (event.key === "=" || event.key === "+")) {
			event.preventDefault();
			event.stopImmediatePropagation();
			ipcRenderer.sendToHost("hasilan:browser-zoom", "in");
			return;
		}
		if (mod && event.key === "-") {
			event.preventDefault();
			event.stopImmediatePropagation();
			ipcRenderer.sendToHost("hasilan:browser-zoom", "out");
			return;
		}
		if (mod && event.key === "0") {
			event.preventDefault();
			event.stopImmediatePropagation();
			ipcRenderer.sendToHost("hasilan:browser-zoom", "reset");
			return;
		}
		if (mode && event.key === "Escape") {
			clear();
			ipcRenderer.sendToHost("hasilan:browser-cancel");
		}
	},
	true,
);
window.addEventListener(
	"pointermove",
	(event) => {
		if (!event.isTrusted) return;
		if (mode === "element") {
			const target = document.elementFromPoint(event.clientX, event.clientY);
			if (target) box(target.getBoundingClientRect(), describeTarget(target));
		} else if (mode === "text" && textAnchor) {
			const end = document.caretRangeFromPoint(event.clientX, event.clientY);
			if (end)
				window
					.getSelection()
					?.setBaseAndExtent(
						textAnchor.startContainer,
						textAnchor.startOffset,
						end.startContainer,
						end.startOffset,
					);
		} else if (mode === "region" && start)
			box(
				{
					x: Math.min(start.x, event.clientX),
					y: Math.min(start.y, event.clientY),
					width: Math.abs(start.x - event.clientX),
					height: Math.abs(start.y - event.clientY),
				},
				"範囲",
			);
	},
	true,
);
window.addEventListener(
	"pointerdown",
	(event) => {
		if (!event.isTrusted) return;
		if (inspecting && event.button === 0) {
			mode = event.shiftKey ? "text" : "region";
			if (mode === "text") {
				textAnchor = document.caretRangeFromPoint(event.clientX, event.clientY);
				window.getSelection()?.removeAllRanges();
				suppressClick = true;
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		}
		if ((mode === "region" || mode === "element") && event.button === 0) {
			suppressClick = true;
			if (mode === "region") start = { x: event.clientX, y: event.clientY };
			event.preventDefault();
			event.stopImmediatePropagation();
		}
	},
	true,
);
window.addEventListener(
	"pointerup",
	(event) => {
		if (!event.isTrusted || !mode || event.button !== 0) return;
		if (mode === "element") {
			event.preventDefault();
			event.stopImmediatePropagation();
			const target = document.elementFromPoint(event.clientX, event.clientY);
			if (target) finish(target.getBoundingClientRect(), target);
		} else if (mode === "region" && start) {
			event.preventDefault();
			event.stopImmediatePropagation();
			const rect = {
				x: Math.min(start.x, event.clientX),
				y: Math.min(start.y, event.clientY),
				width: Math.abs(start.x - event.clientX),
				height: Math.abs(start.y - event.clientY),
			};
			if (rect.width >= 4 && rect.height >= 4) finish(rect);
			else if (inspecting) {
				const target = document.elementFromPoint(event.clientX, event.clientY);
				if (target) {
					mode = "element";
					finish(target.getBoundingClientRect(), target);
				} else {
					clear();
					ipcRenderer.sendToHost("hasilan:browser-cancel");
				}
			} else {
				clear();
				ipcRenderer.sendToHost("hasilan:browser-cancel");
			}
		} else if (mode === "text") {
			textAnchor = null;
			const selection = window.getSelection();
			if (!selection || selection.isCollapsed || !selection.rangeCount) {
				if (inspecting) mode = "element";
				return;
			}
			const range = selection.getRangeAt(0);
			const node = range.commonAncestorContainer;
			finish(
				range.getBoundingClientRect(),
				node instanceof Element ? node : (node.parentElement ?? undefined),
				range.cloneRange(),
				selection.toString(),
			);
		}
	},
	true,
);
window.addEventListener(
	"click",
	(event) => {
		if (suppressClick) {
			suppressClick = false;
			event.preventDefault();
			event.stopImmediatePropagation();
		}
	},
	true,
);
