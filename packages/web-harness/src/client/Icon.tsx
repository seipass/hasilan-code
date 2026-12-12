import type { SVGProps } from "react";

/**
 * One stroke-icon set for every compact control. Text glyphs (×, ↑, ■, ☰) rendered
 * differently per font and carried no accessible name, so controls that hold only an
 * icon must pass `aria-label` on the button, not here.
 */
const paths = {
	close: "M6 6l12 12M18 6L6 18",
	plus: "M12 5v14M5 12h14",
	minus: "M5 12h14",
	check: "M5 13l4 4L19 7",
	send: "M12 19V5M5 12l7-7 7 7",
	menu: "M4 7h16M4 12h16M4 17h16",
	more: "M6 12h.01M12 12h.01M18 12h.01",
	pencil: "M4 20h4l10-10-4-4L4 16v4zM14 6l4 4",
	refresh: "M20 11a8 8 0 10-2.5 5.7M20 5v6h-6",
	search: "M11 4a7 7 0 105 11.7L20 20M11 4a7 7 0 015 11.7",
	chevronDown: "M6 9l6 6 6-6",
	chevronRight: "M9 6l6 6-6 6",
	chevronLeft: "M15 6l-6 6 6 6",
	arrowUpRight: "M7 17L17 7M9 7h8v8",
	folder: "M4 5h6l2 3h8v11H4z",
	settings: "M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1A1.7 1.7 0 004.6 9a1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z",
	panel: "M4 4h16v16H4zM15 4v16",
	trash: "M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13",
	external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
	graph: "M12 4a2 2 0 100 4 2 2 0 000-4zM4 16a2 2 0 100 4 2 2 0 000-4zM20 16a2 2 0 100 4 2 2 0 000-4zM12 8v4M12 12L6 15M12 12l6 3",
	list: "M4 6h16M4 12h16M4 18h16",
	gauge: "M12 20a8 8 0 110-16 8 8 0 010 16zM12 12l3.5-3.5",
	copy: "M9 9h10v10H9zM5 15V5h10",
	undo: "M9 14L4 9l5-5M4 9h9a6 6 0 016 6v4",
	retry: "M20 11a8 8 0 10-2.5 5.7M20 5v6h-6",
	grip: "M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01",
	gitPr: "M6 6a2 2 0 100-4 2 2 0 000 4zM6 22a2 2 0 100-4 2 2 0 000 4zM18 22a2 2 0 100-4 2 2 0 000 4zM6 8v10M18 18V9a3 3 0 00-3-3h-3M14 4l-2 2 2 2",
	gitBranch: "M6 3v12M18 9a3 3 0 100-6 3 3 0 000 6zM6 21a3 3 0 100-6 3 3 0 000 6zM18 9a9 9 0 01-9 9",
	gitMerge: "M6 6a2 2 0 100-4 2 2 0 000 4zM6 22a2 2 0 100-4 2 2 0 000 4zM18 18a2 2 0 100-4 2 2 0 000 4zM6 8v10M6 8a8 8 0 0010 8",
	dock: "M15 9l5-5M20 4h-4M20 4v4M9 15l-5 5M4 20h4M4 20v-4",
	split: "M16 3h5v5M21 3l-7 7M16 21h5v-5M21 21l-7-7M3 12h11",
	warning: "M12 3L2.5 20h19L12 3zM12 10v4M12 17h.01",
	clock: "M12 6v6l4 2M12 21a9 9 0 100-18 9 9 0 000 18z",
	chevronUp: "M18 15l-6-6-6 6",
	laptop: "M4 6a2 2 0 012-2h12a2 2 0 012 2v9H4V6zM2 18h20",
	sparkles: "M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3zM18.5 15l.8 2.2L21.5 18l-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z",
	chat: "M5 6h14a2 2 0 012 2v7a2 2 0 01-2 2H9l-4 3v-3H5a2 2 0 01-2-2V8a2 2 0 012-2z",
	brain: "M9.5 4.5a3.2 3.2 0 00-3.1 3.9A3 3 0 004.5 11.3a3.1 3.1 0 002 2.9 3.2 3.2 0 003 4.3H11v-14H9.5zM14.5 4.5H13v14h1.5a3.2 3.2 0 003-4.3 3.1 3.1 0 002-2.9 3 3 0 00-1.9-2.9 3.2 3.2 0 00-3.1-3.9z",
	grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
	terminal: "M4 17l6-5-6-5M12 19h8",
	plug: "M12 22v-5M9 8V2M15 8V2M18 8v5a6 6 0 01-12 0V8z",
	codex: "M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z",
	// Filled shapes are drawn as full-size squares; the path strings are unused.
	stop: "",
	stopAll: "",
} as const;

export type IconName = keyof typeof paths;

/**
 * One size per control family. Picking sizes per call site produced 13/14/15/17/18/20px
 * icons inside the same toolbar, which read as uneven stroke weight and rhythm.
 */
export const ICON_SIZES = { inline: 14, control: 16, primary: 18, chrome: 20 } as const;
export type IconSize = keyof typeof ICON_SIZES;

/** Filled shapes need no stroke; everything else uses the shared 1.8px line weight. */
const filled: ReadonlySet<IconName> = new Set(["stop", "stopAll"]);
const filledPaths: ReadonlySet<IconName> = new Set(["codex"]);

export function Icon({ name, size = "control", ...props }: { name: IconName; size?: IconSize } & Omit<SVGProps<SVGSVGElement>, "name">) {
	const box = ICON_SIZES[size];
	if (filled.has(name))
		return (
			<svg viewBox="0 0 24 24" width={box} height={box} fill="currentColor" aria-hidden="true" focusable="false" data-icon-size={size} {...props}>
				<rect x="5.5" y="5.5" width="13" height="13" rx="1.6" />
			</svg>
		);
	if (filledPaths.has(name))
		return (
			<svg viewBox="0 0 24 24" width={box} height={box} fill="currentColor" aria-hidden="true" focusable="false" data-icon-size={size} {...props}>
				<path d={paths[name]} />
			</svg>
		);
	return (
		<svg viewBox="0 0 24 24" width={box} height={box} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" data-icon-size={size} {...props}>
			<path d={paths[name]} />
		</svg>
	);
}
