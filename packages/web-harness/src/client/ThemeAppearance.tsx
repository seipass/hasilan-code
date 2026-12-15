import { type CSSProperties, useEffect, useState } from "react";
import { Check } from "typebox/value";
import { DEFAULT_THEME_ID, standardTheme } from "../shared/plugin-profile.ts";
import { appearanceSchema, type Appearance } from "../shared/ui-preferences.ts";
import { CURSOR_CODE_FONT_STACK, formatFontStack } from "./FontAppearance.tsx";
import { usePluginProfile } from "./plugins/profile.tsx";
import { usePreferenceState } from "./preferences.ts";
import { Select } from "./Select.tsx";
import "./ThemeAppearance.css";

const KEY = "pi-web-appearance";
const DEFAULT: Appearance = {
	paletteVersion: 5,
	mode: "dark",
	dark: standardTheme.dark,
	light: standardTheme.light,
	codeTheme: "auto", contentFont: "", codeFont: "", uiSize: 13, codeSize: 13, translucentSidebar: false,
};
type Variant = "dark" | "light";
function contrastText(hex: string): string {
	const clean = hex.replace(/^#/, "");
	if (!/^[0-9a-f]{6}$/i.test(clean)) return "#ffffff";
	const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
	const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
	const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
	const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
	return luminance > 0.62 ? "#111110" : "#ffffff";
}
function readAppearance(raw: string | null): Appearance {
	try {
		const value: unknown = JSON.parse(raw ?? "null");
		if (!Check(appearanceSchema, value)) return DEFAULT;
		if (value.paletteVersion === 5) return value;
		const isV1Dark = value.dark.background.toLowerCase() === "#111111" && value.dark.foreground.toLowerCase() === "#e2e2e2" && value.dark.accent.toLowerCase() === "#e2e2e2" && value.dark.contrast === 50;
		const isV1Light = value.light.background.toLowerCase() === "#f5f5f5" && value.light.foreground.toLowerCase() === "#1a1a1a" && value.light.accent.toLowerCase() === "#1a1a1a" && value.light.contrast === 50;
		const isV2Dark = value.dark.background.toLowerCase() === "#111111" && value.dark.foreground.toLowerCase() === "#f5f5f5" && value.dark.accent.toLowerCase() === "#f5f5f5" && value.dark.contrast === 50;
		const isV2Light = value.light.background.toLowerCase() === "#fcfcfc" && value.light.foreground.toLowerCase() === "#1c1c1c" && value.light.accent.toLowerCase() === "#1c1c1c" && value.light.contrast === 50;
		const isV3Dark = value.dark.background.toLowerCase() === "#191919" && value.dark.foreground.toLowerCase() === "#f5f5f5" && value.dark.accent.toLowerCase() === "#1372da" && value.dark.contrast === 50;
		const isV3Light = value.light.background.toLowerCase() === "#ffffff" && value.light.foreground.toLowerCase() === "#1c1c1c" && value.light.accent.toLowerCase() === "#1680f3" && value.light.contrast === 50;
		const isV4Dark = value.dark.background.toLowerCase() === "#18191d" && value.dark.foreground.toLowerCase() === "#f4f5f7" && value.dark.accent.toLowerCase() === "#2580f0" && value.dark.contrast === 50;
		const isV4Light = value.light.background.toLowerCase() === "#ffffff" && value.light.foreground.toLowerCase() === "#18191d" && value.light.accent.toLowerCase() === "#0e6ee0" && value.light.contrast === 50;
		const migrateDark =
			value.paletteVersion === 4
				? isV4Dark
				: value.paletteVersion === 3
					? isV3Dark
					: value.paletteVersion === 2
						? isV2Dark
						: isV1Dark || isV2Dark || isV3Dark || isV4Dark;
		const migrateLight =
			value.paletteVersion === 4
				? isV4Light
				: value.paletteVersion === 3
					? isV3Light
					: value.paletteVersion === 2
						? isV2Light
						: isV1Light || isV2Light || isV3Light || isV4Light;
		return {
			...value,
			paletteVersion: 5,
			dark: migrateDark ? standardTheme.dark : value.dark,
			light: migrateLight ? standardTheme.light : value.light,
		};
	}
	catch { return DEFAULT; }
}

const initialThemes = [{ id: DEFAULT_THEME_ID, customizable: true, ...standardTheme }];

function useThemeSelection(themeId: string | undefined) {
	const themes = usePluginProfile()?.themes ?? initialThemes;
	const selectedTheme = themes.find(({ id }) => id === themeId) ?? themes.find(({ id }) => id === DEFAULT_THEME_ID);
	return { themes, selectedTheme };
}

/** Applies synchronized appearance preferences outside the settings dialog. */
export function ApplicationTheme() {
	const [settings] = usePreferenceState(KEY, DEFAULT, readAppearance);
	const { selectedTheme } = useThemeSelection(settings.themeId);
	const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
	useEffect(() => {
		const media = window.matchMedia("(prefers-color-scheme: dark)");
		const change = () => setSystemDark(media.matches);
		media.addEventListener("change", change);
		return () => media.removeEventListener("change", change);
	}, []);
	useEffect(() => {
		const root = document.documentElement;
		const variant = settings.mode === "system" ? systemDark ? "dark" : "light" : settings.mode;
		const theme = selectedTheme?.customizable ? settings[variant] : selectedTheme?.[variant] ?? DEFAULT[variant];
		const code = settings.codeTheme === "auto" ? variant : settings.codeTheme;
		const mix = (color: string, percent: number, base = theme.background) => `color-mix(in srgb, ${color} ${percent}%, ${base})`;
		const amount = 0.65 + theme.contrast / 100;
		const isDefaultDark =
			variant === "dark" &&
			theme.background.toLowerCase() === "#141518" &&
			theme.foreground.toLowerCase() === "#eceef2" &&
			theme.accent.toLowerCase() === "#3574e2" &&
			theme.contrast === 50;
		const isDefaultLight =
			variant === "light" &&
			theme.background.toLowerCase() === "#fbfcfd" &&
			theme.foreground.toLowerCase() === "#17191d" &&
			theme.accent.toLowerCase() === "#2563eb" &&
			theme.contrast === 50;
		const inputField = isDefaultDark ? "#18191e" : isDefaultLight ? "#f4f6f9" : mix(theme.foreground, variant === "dark" ? 4.5 : 2.5);
		const colors: Record<string, string> = {
			"--surface": theme.background,
			"--surface-sunken": isDefaultDark ? "#0d0e11" : isDefaultLight ? "#eff1f5" : variant === "dark" ? mix("#000000", 26) : mix(theme.foreground, 4.5 * amount),
			"--surface-sidebar": isDefaultDark ? "#0e0f12" : isDefaultLight ? "#f3f4f7" : variant === "dark" ? mix("#000000", 34) : mix(theme.foreground, 5 * amount),
			"--surface-elevated": isDefaultDark ? "#22242a" : isDefaultLight ? "#ffffff" : variant === "dark" ? mix(theme.foreground, 8 * amount) : "#ffffff",
			"--surface-rim": variant === "dark" ? "rgba(255, 255, 255, 0.05)" : "rgba(255, 255, 255, 0.90)",
			"--cursor-bg-input-field": inputField,
			"--cursor-bg-card": isDefaultDark ? "#1b1c21" : isDefaultLight ? "#f2f4f8" : mix(theme.foreground, variant === "dark" ? 5 : 3.5),
			"--cursor-bg-quaternary": isDefaultDark ? "rgba(236, 238, 242, 0.035)" : isDefaultLight ? "rgba(23, 25, 29, 0.035)" : mix(theme.foreground, 4, "transparent"),
			"--cursor-bg-tertiary": isDefaultDark ? "rgba(236, 238, 242, 0.055)" : isDefaultLight ? "rgba(23, 25, 29, 0.055)" : mix(theme.foreground, 6, "transparent"),
			"--cursor-bg-secondary": isDefaultDark ? "rgba(236, 238, 242, 0.08)" : isDefaultLight ? "rgba(23, 25, 29, 0.075)" : mix(theme.foreground, 8.5, "transparent"),
			"--cursor-bg-secondary-hover": isDefaultDark ? "rgba(236, 238, 242, 0.13)" : isDefaultLight ? "rgba(23, 25, 29, 0.11)" : mix(theme.foreground, variant === "dark" ? 14 : 12, "transparent"),
			"--cursor-bg-secondary-active": isDefaultDark ? "rgba(236, 238, 242, 0.18)" : isDefaultLight ? "rgba(23, 25, 29, 0.16)" : mix(theme.foreground, 20, "transparent"),
			"--elevation-sm": variant === "dark" ? "0 1px 2px rgba(0, 0, 0, 0.34), 0 4px 12px rgba(0, 0, 0, 0.24)" : "0 1px 2px rgba(15, 18, 24, 0.06), 0 4px 12px rgba(15, 18, 24, 0.08)",
			"--elevation-md": variant === "dark" ? "inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 0 0 1px rgba(255, 255, 255, 0.07), 0 10px 28px rgba(0, 0, 0, 0.48)" : "0 0 0 1px rgba(23, 25, 29, 0.08), 0 10px 28px rgba(15, 18, 24, 0.12)",
			"--elevation-lg": variant === "dark" ? "inset 0 1px 0 rgba(255, 255, 255, 0.07), 0 0 0 1px rgba(255, 255, 255, 0.08), 0 20px 56px rgba(0, 0, 0, 0.58)" : "0 0 0 1px rgba(23, 25, 29, 0.09), 0 20px 52px rgba(15, 18, 24, 0.16)",
			"--cursor-box-shadow-sm": "var(--elevation-sm)",
			"--cursor-box-shadow-base": "var(--elevation-md)",
			"--cursor-box-shadow-lg": "var(--elevation-lg)",
			"--surface-panel": isDefaultDark ? "#111215" : isDefaultLight ? "#f6f7f9" : variant === "dark" ? mix("#000000", 22) : mix(theme.foreground, 3 * amount),
			"--surface-raised": isDefaultDark ? "#1e2026" : isDefaultLight ? "#ffffff" : variant === "dark" ? mix(theme.foreground, 5.5 * amount) : mix("#ffffff", 86),
			"--surface-hover": isDefaultDark ? "rgba(236, 238, 242, 0.07)" : isDefaultLight ? "rgba(23, 25, 29, 0.06)" : mix(theme.foreground, (variant === "dark" ? 8.5 : 7) * amount),
			"--menu-hover": isDefaultDark ? "rgba(236, 238, 242, 0.07)" : isDefaultLight ? "rgba(23, 25, 29, 0.06)" : mix(theme.foreground, (variant === "dark" ? 7.5 : 6) * amount),
			"--list-active-bg": isDefaultDark ? "rgba(236, 238, 242, 0.08)" : isDefaultLight ? "rgba(23, 25, 29, 0.075)" : variant === "dark" ? mix(theme.foreground, 6 * amount) : mix(theme.foreground, 8 * amount),
			"--list-active-fg": isDefaultDark ? "#eceef2" : theme.foreground,
			"--list-inactive-bg": isDefaultDark ? "rgba(236, 238, 242, 0.045)" : isDefaultLight ? "rgba(23, 25, 29, 0.045)" : variant === "dark" ? mix(theme.foreground, 6 * amount) : mix(theme.foreground, 6 * amount),
			"--list-inactive-fg": isDefaultDark ? "#dce0e7" : theme.foreground,
			"--list-hover-bg": isDefaultDark ? "rgba(236, 238, 242, 0.065)" : isDefaultLight ? "rgba(23, 25, 29, 0.06)" : mix(theme.foreground, (variant === "dark" ? 8.5 : 6) * amount),
			"--list-hover-fg": isDefaultDark ? "#eceef2" : theme.foreground,
			"--input-surface": isDefaultDark ? "#18191e" : isDefaultLight ? "#ffffff" : variant === "dark" ? mix(theme.foreground, 6 * amount) : "#ffffff",
			"--input-filter-surface": isDefaultDark ? "#16171c" : isDefaultLight ? "#ffffff" : variant === "dark" ? mix(theme.foreground, 5 * amount) : "#ffffff",
			"--input-fg": isDefaultDark ? "#eceef2" : theme.foreground,
			"--input-placeholder": `color-mix(in srgb, ${theme.foreground} 38%, transparent)`,
			"--button-bg": isDefaultDark ? "#3574e2" : isDefaultLight ? "#2563eb" : theme.accent,
			"--button-fg": isDefaultDark || isDefaultLight ? "#ffffff" : contrastText(theme.accent),
			"--button-hover-bg": isDefaultDark ? "#4683ec" : isDefaultLight ? "#1d4ed8" : mix(theme.accent, 84, variant === "dark" ? "#ffffff" : "#000000"),
			"--button-secondary-bg": isDefaultDark ? "rgba(236, 238, 242, 0.06)" : isDefaultLight ? "rgba(23, 25, 29, 0.055)" : mix(theme.foreground, 8 * amount),
			"--button-secondary-fg": isDefaultDark ? "#e2e5eb" : isDefaultLight ? "#17191d" : mix(theme.foreground, 82),
			"--button-secondary-hover-bg": isDefaultDark ? "rgba(236, 238, 242, 0.11)" : isDefaultLight ? "rgba(23, 25, 29, 0.10)" : mix(theme.foreground, 12 * amount),
			"--surface-inverse": theme.foreground,
			"--on-surface": theme.foreground,
			"--on-surface-strong": isDefaultDark ? "#f5f5f5" : theme.foreground,
			"--on-surface-sidebar": isDefaultDark ? "rgba(245, 245, 245, 0.74)" : isDefaultLight ? "rgba(28, 28, 28, 0.74)" : mix(theme.foreground, variant === "dark" ? 84 : 80),
			"--on-surface-secondary": isDefaultDark ? "rgba(245, 245, 245, 0.74)" : isDefaultLight ? "rgba(28, 28, 28, 0.74)" : mix(theme.foreground, variant === "dark" ? 80 : 76),
			"--on-surface-muted": isDefaultDark ? "rgba(245, 245, 245, 0.60)" : isDefaultLight ? "rgba(28, 28, 28, 0.60)" : mix(theme.foreground, variant === "dark" ? 64 : 52),
			"--on-surface-dim": isDefaultDark ? "rgba(245, 245, 245, 0.36)" : isDefaultLight ? "rgba(28, 28, 28, 0.36)" : mix(theme.foreground, 42),
			"--on-surface-inverse": theme.background,
			"--text-primary": theme.foreground,
			"--text-secondary": `color-mix(in srgb, ${theme.foreground} 74%, transparent)`,
			"--text-tertiary": `color-mix(in srgb, ${theme.foreground} 60%, transparent)`,
			"--text-quaternary": `color-mix(in srgb, ${theme.foreground} 36%, transparent)`,
			"--icon-primary": theme.foreground,
			"--icon-secondary": `color-mix(in srgb, ${theme.foreground} 66%, transparent)`,
			"--icon-tertiary": `color-mix(in srgb, ${theme.foreground} 52%, transparent)`,
			"--icon-quaternary": `color-mix(in srgb, ${theme.foreground} 28%, transparent)`,
			"--stroke-primary": `color-mix(in srgb, ${theme.foreground} 20%, transparent)`,
			"--stroke-secondary": `color-mix(in srgb, ${theme.foreground} 12%, transparent)`,
			"--stroke-tertiary": `color-mix(in srgb, ${theme.foreground} 8%, transparent)`,
			"--stroke-quaternary": `color-mix(in srgb, ${theme.foreground} 4%, transparent)`,
			"--tint-hover": `color-mix(in srgb, ${theme.foreground} 8%, transparent)`,
			"--tint-subtle": `color-mix(in srgb, ${theme.foreground} 5%, transparent)`,
			"--titlebar-fg": isDefaultDark ? "rgba(245, 245, 245, 0.66)" : isDefaultLight ? "rgba(28, 28, 28, 0.66)" : mix(theme.foreground, 84),
			"--sidebar-header-fg": isDefaultDark ? "rgba(245, 245, 245, 0.74)" : isDefaultLight ? "rgba(28, 28, 28, 0.74)" : mix(theme.foreground, 76),
			"--tab-inactive-fg": isDefaultDark ? "rgba(245, 245, 245, 0.74)" : isDefaultLight ? "rgba(28, 28, 28, 0.74)" : mix(theme.foreground, 52),
			"--link-fg": isDefaultDark ? "#7aa8f8" : isDefaultLight ? "#2563eb" : variant === "dark" ? theme.foreground : "#1a1a1a",
			"--link-hover-fg": variant === "dark" ? "#ffffff" : "#000000",
			"--primary": theme.accent,
			"--primary-hover": isDefaultDark ? "#4683ec" : isDefaultLight ? "#1d4ed8" : mix(theme.accent, 82, variant === "dark" ? "#ffffff" : "#000000"),
			"--primary-container": isDefaultDark ? "rgba(53, 116, 226, 0.16)" : isDefaultLight ? "rgba(37, 99, 235, 0.10)" : mix(theme.accent, variant === "dark" ? 16 : 12),
			"--on-primary": isDefaultDark || isDefaultLight ? "#ffffff" : contrastText(theme.accent),
			"--checkbox-accent": isDefaultDark ? "#3574e2" : isDefaultLight ? "#2563eb" : theme.accent,
			"--on-checkbox-accent": isDefaultDark || isDefaultLight ? "#ffffff" : contrastText(theme.accent),
			"--on-primary-container": theme.foreground,
			"--secondary": isDefaultDark ? "#7aa8f8" : isDefaultLight ? "#2563eb" : variant === "dark" ? "#75beff" : "#2472c8",
			"--secondary-hover": isDefaultDark ? "#98bdff" : variant === "dark" ? "#9ad0ff" : "#1b5ca6",
			"--secondary-container": isDefaultDark ? "rgba(76, 195, 138, 0.13)" : isDefaultLight ? "rgba(16, 140, 88, 0.10)" : mix(variant === "dark" ? "#75beff" : "#2472c8", variant === "dark" ? 16 : 12),
			"--on-secondary-container": theme.foreground,
			"--success": isDefaultDark ? "#4cc38a" : isDefaultLight ? "#107c4e" : variant === "dark" ? "#73c991" : "#0d8a55",
			"--warning": isDefaultDark ? "#e5a93b" : isDefaultLight ? "#a66000" : variant === "dark" ? "#cca700" : "#9a7700",
			"--danger": isDefaultDark ? "#e56b6f" : isDefaultLight ? "#c62835" : variant === "dark" ? "#f48771" : "#c73a34",
			"--success-container": isDefaultDark ? "rgba(76, 195, 138, 0.13)" : isDefaultLight ? "rgba(16, 124, 78, 0.10)" : mix(variant === "dark" ? "#73c991" : "#0d8a55", variant === "dark" ? 15 : 11),
			"--warning-container": isDefaultDark ? "rgba(229, 169, 59, 0.13)" : isDefaultLight ? "rgba(166, 96, 0, 0.10)" : mix(variant === "dark" ? "#cca700" : "#9a7700", variant === "dark" ? 15 : 12),
			"--danger-container": isDefaultDark ? "rgba(229, 107, 111, 0.14)" : isDefaultLight ? "rgba(198, 40, 53, 0.10)" : mix(variant === "dark" ? "#f48771" : "#c73a34", variant === "dark" ? 15 : 11),
			"--on-success-container": isDefaultDark ? "#80d1c1" : isDefaultLight ? "#007062" : variant === "dark" ? "#73c991" : "#0d8a55",
			"--on-warning-container": isDefaultDark ? "#f9b25a" : isDefaultLight ? "#905300" : variant === "dark" ? "#cca700" : "#9a7700",
			"--on-danger-container": isDefaultDark ? "#ff7f7a" : isDefaultLight ? "#ad1f2a" : variant === "dark" ? "#f48771" : "#c73a34",
			"--border-sidebar": isDefaultDark ? "rgba(245, 245, 245, 0.08)" : isDefaultLight ? "rgba(28, 28, 28, 0.08)" : mix(theme.foreground, 7 * amount),
			"--border-topbar": isDefaultDark ? "rgba(245, 245, 245, 0.08)" : isDefaultLight ? "rgba(28, 28, 28, 0.08)" : mix(theme.foreground, 7 * amount),
			"--border-panel": isDefaultDark ? "rgba(245, 245, 245, 0.08)" : isDefaultLight ? "rgba(28, 28, 28, 0.08)" : mix(theme.foreground, 11 * amount),
			"--border-tab": isDefaultDark ? "rgba(245, 245, 245, 0.12)" : isDefaultLight ? "rgba(28, 28, 28, 0.12)" : mix(theme.foreground, 8 * amount),
			"--border-tabs-bar": isDefaultDark ? "rgba(245, 245, 245, 0.08)" : isDefaultLight ? "rgba(28, 28, 28, 0.08)" : mix(theme.foreground, 8 * amount),
			"--border-group": isDefaultDark ? "rgba(245, 245, 245, 0.14)" : isDefaultLight ? "rgba(28, 28, 28, 0.14)" : mix(theme.foreground, 14 * amount),
			"--border-subtle": isDefaultDark ? "rgba(245, 245, 245, 0.08)" : isDefaultLight ? "rgba(28, 28, 28, 0.08)" : mix(theme.foreground, 7 * amount),
			"--border": isDefaultDark ? "rgba(245, 245, 245, 0.12)" : isDefaultLight ? "rgba(28, 28, 28, 0.12)" : mix(theme.foreground, 12 * amount),
			"--border-strong": isDefaultDark ? "rgba(245, 245, 245, 0.20)" : isDefaultLight ? "rgba(28, 28, 28, 0.20)" : mix(theme.foreground, 20 * amount),
			"--menu-separator": isDefaultDark ? "rgba(245, 245, 245, 0.08)" : isDefaultLight ? "rgba(28, 28, 28, 0.08)" : mix(theme.foreground, 10 * amount),
			"--tree-indent-guide": isDefaultDark ? "rgba(245, 245, 245, 0.14)" : mix(theme.foreground, 28),
			"--badge-bg": isDefaultDark ? "rgba(245, 245, 245, 0.10)" : isDefaultLight ? "rgba(28, 28, 28, 0.08)" : mix(theme.foreground, 10),
			"--badge-fg": isDefaultDark ? "rgba(245, 245, 245, 0.72)" : theme.foreground,
			"--selection-fill": isDefaultDark ? "rgba(245, 245, 245, 0.08)" : isDefaultLight ? "rgba(28, 28, 28, 0.08)" : `color-mix(in srgb, ${theme.foreground} ${variant === "dark" ? 11 : 8}%, transparent)`,
			"--text-selection-bg": isDefaultDark ? "#3a3a3a" : `color-mix(in srgb, ${theme.accent} 22%, transparent)`,
			"--text-selection-fg": isDefaultDark ? "#ffffff" : theme.foreground,
			"--focus-ring": isDefaultDark ? "rgba(96, 165, 250, 0.85)" : isDefaultLight ? "rgba(14, 110, 224, 0.80)" : `color-mix(in srgb, ${theme.accent} 82%, ${theme.foreground})`,
			"--heatmap-0": variant === "dark" ? "rgba(245, 245, 245, 0.06)" : "#ebedf0",
			"--heatmap-1": variant === "dark" ? "#0e4429" : "#9be9a8",
			"--heatmap-2": variant === "dark" ? "#006d32" : "#40c463",
			"--heatmap-3": variant === "dark" ? "#26a641" : "#30a14e",
			"--heatmap-4": variant === "dark" ? "#39d353" : "#216e39",
			"--scroll-thumb": isDefaultDark ? "rgba(245, 245, 245, 0.14)" : isDefaultLight ? "rgba(28, 28, 28, 0.14)" : mix(theme.foreground, 22),
			"--scroll-thumb-hover": isDefaultDark ? "rgba(245, 245, 245, 0.24)" : isDefaultLight ? "rgba(28, 28, 28, 0.24)" : mix(theme.foreground, 32),
			"--scroll-thumb-active": isDefaultDark ? "rgba(245, 245, 245, 0.34)" : isDefaultLight ? "rgba(28, 28, 28, 0.34)" : mix(theme.foreground, 42),
			"--diff-add-bg": isDefaultDark || isDefaultLight ? "#14c16f24" : variant === "dark" ? "#9bb95533" : "#dcfce7",
			"--diff-add-fg": isDefaultDark ? "#73d697" : isDefaultLight ? "#00723e" : variant === "dark" ? "#98c379" : "#166534",
			"--diff-remove-bg": isDefaultDark ? "#fe324138" : isDefaultLight ? "#fb2b3e38" : variant === "dark" ? "#ff000033" : "#fee2e2",
			"--diff-remove-fg": isDefaultDark ? "#ff7f7a" : isDefaultLight ? "#ad1f2a" : variant === "dark" ? "#e06c75" : "#991b1b",
			"--diff-hunk-fg": isDefaultDark ? "#8fbfff" : isDefaultLight ? "#085ab2" : variant === "dark" ? "#61afef" : "#1d4ed8",
			"--diff-border": isDefaultDark ? "#444444" : mix(theme.foreground, 16 * amount),
			"--git-added": isDefaultDark ? "#73d697" : isDefaultLight ? "#00723e" : variant === "dark" ? "#81b88b" : "#15803d",
			"--git-modified": isDefaultDark ? "#f69f16" : isDefaultLight ? "#aa6300" : variant === "dark" ? "#e2c08d" : "#b45309",
			"--git-deleted": isDefaultDark ? "#ff7f7a" : isDefaultLight ? "#ad1f2a" : variant === "dark" ? "#c74e39" : "#b91c1c",
			"--git-ignored": isDefaultDark ? "#999999" : isDefaultLight ? "#777777" : variant === "dark" ? "#8c8c8c" : "#737373",
			"--glass-surface": variant === "dark" ? "color-mix(in srgb, var(--surface-raised) 86%, transparent)" : "color-mix(in srgb, #ffffff 80%, var(--surface))",
			"--glass-panel": variant === "dark" ? "color-mix(in srgb, var(--surface-panel) 90%, transparent)" : "color-mix(in srgb, var(--surface-panel) 84%, transparent)",
			"--glass-popup": "var(--surface-elevated)",
			"--glass-card": "var(--cursor-bg-card)",
			"--glass-pill": variant === "dark" ? "color-mix(in srgb, var(--surface-hover) 72%, transparent)" : "color-mix(in srgb, #ffffff 74%, var(--surface-hover))",
			"--glass-rim": variant === "dark" ? "rgba(255, 255, 255, 0.06)" : "rgba(255, 255, 255, 0.9)",
			"--glass-rim-soft": variant === "dark" ? "rgba(255, 255, 255, 0.04)" : "rgba(255, 255, 255, 0.68)",
			"--glass-shadow": "var(--cursor-box-shadow-base)",
			"--glass-shadow-sm": "var(--cursor-box-shadow-sm)",
			"--glass-dialog-shadow": "var(--cursor-box-shadow-lg)",
			"--composer-surface": inputField,
			"--composer-border": `color-mix(in srgb, ${theme.foreground} 10%, transparent)`,
			"--composer-shadow": "inset 0 1px 0 var(--surface-rim), var(--elevation-sm)",
			"--dialog-scrim": isDefaultDark ? "rgba(0, 0, 0, 0.54)" : isDefaultLight ? "rgba(15, 18, 24, 0.22)" : variant === "dark" ? "rgba(0, 0, 0, 0.56)" : "rgba(15, 18, 24, 0.26)",
			"--font-content": formatFontStack(settings.contentFont, "inherit"),
			"--font-code": formatFontStack(settings.codeFont, CURSOR_CODE_FONT_STACK),
			"--font-mono": "var(--font-code)",
			"--text-code": `${settings.codeSize}px`, "--text-reading": `${settings.uiSize + 1}px`,
			"--text-control": `${settings.uiSize}px`, "--text-2xs": `${Math.max(12, settings.uiSize - 1)}px`,
			"--text-xs": `${Math.max(12, settings.uiSize - 1)}px`, "--text-sm": `${settings.uiSize}px`,
			"--text-md": `${settings.uiSize + 1}px`, "--text-base": `${settings.uiSize + 1}px`,
			"--text-lg": `${settings.uiSize + 3}px`, "--text-xl": `${settings.uiSize + 5}px`,
			"--text-2xl": `${settings.uiSize + 7}px`, "--text-3xl": `${settings.uiSize + 11}px`,
			"--text-4xl": `${settings.uiSize + 15}px`,
			"--editor-surface": isDefaultDark || isDefaultLight ? code === "dark" ? "#141518" : "#fbfcfd" : settings.codeTheme === "auto" ? "var(--surface)" : code === "dark" ? "#0e0f12" : "#f5f6f9",
			"--editor-gutter": isDefaultDark || isDefaultLight ? code === "dark" ? "#141518" : "#fbfcfd" : settings.codeTheme === "auto" ? (variant === "dark" ? "var(--surface-raised)" : "var(--surface-panel)") : code === "dark" ? "#141518" : "#eef0f4",
			"--editor-line-number": isDefaultDark || isDefaultLight ? code === "dark" ? "#f5f5f55c" : "#1c1c1c5c" : code === "dark" ? "#a3a3a3" : "#737373",
			"--editor-line-number-active": isDefaultDark || isDefaultLight ? code === "dark" ? "#bdbdbd" : "#626262" : code === "dark" ? "#bdbdbd" : "#1a1a1a",
			"--editor-line-highlight": isDefaultDark || isDefaultLight ? code === "dark" ? "#2a2a2a" : "#ededed" : code === "dark" ? "#ffffff0a" : "#00000008",
			"--editor-line-highlight-border": code === "dark" ? "#282828" : "#e5e5e5",
			"--editor-cursor": isDefaultDark || isDefaultLight ? code === "dark" ? "#f5f5f5" : "#1c1c1c" : code === "dark" ? "#8e8e8e" : "#1a1a1a",
			"--editor-suggest-bg": code === "dark" ? "#252526" : "#ffffff",
			"--editor-suggest-border": code === "dark" ? "#454545" : "#d4d4d4",
			"--editor-suggest-fg": code === "dark" ? "#d4d4d4" : "#1a1a1a",
			"--editor-suggest-selected": code === "dark" ? "#062f4a" : "#e5e5e5",
			"--terminal-fg": isDefaultDark || isDefaultLight ? code === "dark" ? "#f5f5f5" : "#1c1c1c" : code === "dark" ? "#cccccc" : "#1a1a1a",
			"--terminal-cursor": code === "dark" ? "#e6e6e6" : "#1a1a1a",
			"--code-surface": settings.codeTheme === "auto" ? "var(--surface-panel)" : code === "dark" ? "#161616" : "#efefef",
			"--code-text": settings.codeTheme === "auto" ? "var(--on-surface-secondary)" : code === "dark" ? "#bababa" : "#242424",
		};
		const syntax = isDefaultDark || isDefaultLight
			? code === "dark"
				? ["#999999", "#ff9690", "#ad90ff", "#ffaccb", "#ff8750", "#accfff", "#accfff", "#73d697", "#bdbdbd", "#ff9690"]
				: ["#777777", "#8e1921", "#7547d0", "#881551", "#c14c00", "#054991", "#054991", "#00723e", "#626262", "#8e1921"]
			: code === "dark"
				? ["#686868", "#c678dd", "#98c379", "#d19a66", "#61afef", "#e5c07b", "#56b6c2", "#e06c75", "#bababa", "#f44747"]
				: ["#7a7a7a", "#a626a4", "#50a14f", "#986801", "#4078f2", "#c18401", "#0184bc", "#e45649", "#383a42", "#c73a34"];
		["comment", "keyword", "string", "number", "function", "type", "property", "meta", "punctuation", "invalid"].forEach((name, i) => { colors[`--syntax-${name}`] = syntax[i]; });
		for (const [name, value] of Object.entries(colors)) root.style.setProperty(name, value);
		root.style.colorScheme = variant;
		root.style.fontSize = `${settings.uiSize}px`;
		root.dataset.theme = variant;
		root.dataset.translucentSidebar = String(settings.translucentSidebar);
		return () => { for (const name of Object.keys(colors)) root.style.removeProperty(name); root.style.removeProperty("color-scheme"); root.style.removeProperty("font-size"); delete root.dataset.theme; delete root.dataset.translucentSidebar; };
	}, [settings, systemDark, selectedTheme]);
	return null;
}

const DARK_PRESETS = [
	{ name: "hCode Dark（標準）", colors: standardTheme.dark },
	{ name: "Midnight", colors: { background: "#14171f", foreground: "#f5f5f5", accent: "#1372da", contrast: 50 } },
	{ name: "#111 モノクロ", colors: { background: "#111111", foreground: "#f5f5f5", accent: "#f5f5f5", contrast: 50 } },
	{ name: "漆黒 OLED", colors: { background: "#000000", foreground: "#f5f5f5", accent: "#1372da", contrast: 55 } },
] as const;

const LIGHT_PRESETS = [
	{ name: "hCode Light（標準）", colors: standardTheme.light },
	{ name: "モノクロライト", colors: { background: "#fcfcfc", foreground: "#1c1c1c", accent: "#1c1c1c", contrast: 50 } },
	{ name: "ウォームペーパー", colors: { background: "#f5f2eb", foreground: "#1f1d1a", accent: "#1680f3", contrast: 52 } },
] as const;

export function ThemeAppearance() {
	const [settings, setSettings] = usePreferenceState(KEY, DEFAULT, readAppearance);
	const { themes, selectedTheme } = useThemeSelection(settings.themeId);
	const [systemVariant, setSystemVariant] = useState<Variant>(() =>
		window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
	);
	const [share, setShare] = useState("");
	const [message, setMessage] = useState("");
	const [showImport, setShowImport] = useState(false);
	const selected: Variant = settings.mode === "system" ? systemVariant : settings.mode;
	const update = (patch: Partial<Appearance>) => setSettings((old) => ({ ...old, ...patch }));
	const updateVariant = (patch: Partial<Appearance[Variant]>) =>
		setSettings((old) => ({ ...old, [selected]: { ...old[selected], ...patch } }));
	const variant = settings[selected];
	const presets = selected === "dark" ? DARK_PRESETS : LIGHT_PRESETS;

	return (
		<section id="appearance-theme" className="appearance-card theme-appearance">
			<div className="appearance-card-header">
				<div>
					<h3>テーマ</h3>
					<p className="appearance-card-desc">配色・コントラスト・コードブロックの見た目を調整します。</p>
				</div>
				{selectedTheme?.customizable && (
					<div className="appearance-card-actions">
						<button
							type="button"
							className="appearance-ghost-btn"
							onClick={() => {
								setMessage("");
								setShowImport(!showImport);
							}}
						>
							読み込む
						</button>
						<button
							type="button"
							className="appearance-ghost-btn"
							onClick={() => {
								void navigator.clipboard
									.writeText(JSON.stringify({ format: "hasilan-theme-v1", variant: selected, colors: variant }))
									.then(
										() => setMessage("テーマをコピーしました。"),
										() => setMessage("コピーできませんでした。"),
									);
							}}
						>
							コピー
						</button>
						<button
							type="button"
							className="appearance-ghost-btn"
							onClick={() => {
								updateVariant(DEFAULT[selected]);
								setMessage("標準テーマに戻しました。");
							}}
						>
							リセット
						</button>
					</div>
				)}
			</div>

			{themes.some(({ customizable }) => !customizable) && (
				<div className="appearance-setting-row">
					<span className="appearance-row-label">配色</span>
					<Select
						aria-label="配色"
						value={selectedTheme?.id ?? ""}
						onChange={(value) => update({ themeId: value || undefined })}
					>
						{!themes.some(({ id }) => id === DEFAULT_THEME_ID) && <option value="">標準</option>}
						{themes.map(({ id, title }) => (
							<option key={id} value={id}>
								{title}
							</option>
						))}
					</Select>
				</div>
			)}

			<div className="theme-mode-bar">
				<div className="theme-modes" role="group" aria-label="テーマモード">
					{(
						[
							["system", "システム"],
							["light", "ライト"],
							["dark", "ダーク"],
						] as const
					).map(([value, label]) => (
						<button
							type="button"
							key={value}
							aria-pressed={settings.mode === value}
							onClick={() => {
								update({ mode: value });
								if (value === "system") {
									setSystemVariant(window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
								}
							}}
						>
							{label}
						</button>
					))}
				</div>
				{selectedTheme?.customizable && settings.mode === "system" && (
					<div className="theme-variants" role="group" aria-label="編集するテーマ">
						{(["light", "dark"] as const).map((value) => (
							<button
								type="button"
								key={value}
								aria-pressed={selected === value}
								onClick={() => setSystemVariant(value)}
							>
								{value === "light" ? "ライト編集" : "ダーク編集"}
							</button>
						))}
					</div>
				)}
			</div>

			{selectedTheme?.customizable && (
				<>
					{showImport && (
						<div className="theme-import">
							<label>
								テーマの文字列（JSON）
								<textarea value={share} onChange={(event) => setShare(event.currentTarget.value)} rows={3} />
							</label>
							<div className="theme-import-actions">
								<button type="button" className="appearance-ghost-btn" onClick={() => setShowImport(false)}>
									キャンセル
								</button>
								<button
									type="button"
									className="appearance-primary-btn"
									onClick={() => {
										try {
											const data: unknown = JSON.parse(share);
											if (
												!data ||
												typeof data !== "object" ||
												!("colors" in data) ||
												!("format" in data) ||
												data.format !== "hasilan-theme-v1"
											)
												throw new Error();
											const next = { ...settings, [selected]: data.colors };
											if (!Check(appearanceSchema, next)) throw new Error();
											setSettings(next);
											setMessage("テーマを読み込みました。");
											setShowImport(false);
										} catch {
											setMessage("有効なテーマ文字列を入力してください。");
										}
									}}
								>
									適用
								</button>
							</div>
						</div>
					)}

					<div className="theme-presets appearance-preview-grid" role="group" aria-label="配色プリセット">
						{presets.map((preset) => {
							const active =
								variant.background.toLowerCase() === preset.colors.background.toLowerCase() &&
								variant.foreground.toLowerCase() === preset.colors.foreground.toLowerCase() &&
								variant.accent.toLowerCase() === preset.colors.accent.toLowerCase();
							const sidebarBg = selected === "dark"
								? `color-mix(in srgb, #000000 34%, ${preset.colors.background})`
								: `color-mix(in srgb, ${preset.colors.foreground} 4%, ${preset.colors.background})`;
							const panelBg = selected === "dark"
								? `color-mix(in srgb, #000000 20%, ${preset.colors.background})`
								: `color-mix(in srgb, ${preset.colors.foreground} 2%, ${preset.colors.background})`;
							const cardBg = `color-mix(in srgb, ${preset.colors.foreground} ${selected === "dark" ? 6 : 4}%, ${preset.colors.background})`;
							const lineColor = `color-mix(in srgb, ${preset.colors.foreground} 24%, transparent)`;
							const subtleLine = `color-mix(in srgb, ${preset.colors.foreground} 14%, transparent)`;
							return (
								<button
									type="button"
									key={preset.name}
									className={`appearance-card-container theme-preset-card${active ? " is-selected" : ""}`}
									aria-pressed={active}
									onClick={() => updateVariant(preset.colors)}
								>
									<span
										className={`appearance-card-preview-wrapper${active ? " selected" : ""}`}
										style={{ background: preset.colors.background }}
										aria-hidden="true"
									>
										<span className={`appearance-preview-container${active ? "" : " not-selected"}`}>
											<span className="appearance-preview-sidebar" style={{ background: sidebarBg, borderColor: subtleLine }}>
												<i style={{ background: lineColor, width: "68%" }} />
												<i style={{ background: preset.colors.accent, width: "84%", opacity: 0.75 }} />
												<i style={{ background: subtleLine, width: "60%" }} />
												<i style={{ background: subtleLine, width: "74%" }} />
											</span>
											<span className="appearance-preview-chat">
												<span className="appearance-preview-bubble" style={{ background: cardBg, borderColor: subtleLine }}>
													<i style={{ background: lineColor, width: "78%" }} />
												</span>
												<span className="appearance-preview-prose">
													<i style={{ background: lineColor, width: "92%" }} />
													<i style={{ background: subtleLine, width: "66%" }} />
												</span>
												<span className="appearance-preview-composer" style={{ background: cardBg, borderColor: subtleLine }}>
													<i style={{ background: subtleLine, width: "48%" }} />
													<i className="appearance-preview-send" style={{ background: preset.colors.accent }} />
												</span>
											</span>
											<span className="appearance-preview-editor" style={{ background: panelBg, borderColor: subtleLine }}>
												<i style={{ background: preset.colors.accent, width: "58%", opacity: 0.8 }} />
												<i style={{ background: lineColor, width: "86%" }} />
												<i style={{ background: subtleLine, width: "70%" }} />
												<i style={{ background: lineColor, width: "52%" }} />
											</span>
										</span>
									</span>
									<span className="appearance-card-label">
										<span className="theme-preset-dots" aria-hidden="true">
											<i style={{ background: preset.colors.background }} />
											<i style={{ background: preset.colors.accent }} />
										</span>
										<span>{preset.name}</span>
									</span>
								</button>
							);
						})}
					</div>

					<div className="theme-color-grid">
						{(
							[
								["background", "背景"],
								["foreground", "文字"],
								["accent", "アクセント"],
							] as const
						).map(([key, label]) => (
							<label key={key} className="theme-color-card">
								<input
									type="color"
									aria-label={`${label}の色`}
									value={variant[key]}
									onChange={(event) => updateVariant({ [key]: event.currentTarget.value })}
								/>
								<span className="theme-color-meta">
									<strong>{label}</strong>
									<code>{variant[key]}</code>
								</span>
							</label>
						))}
					</div>

					<label className="theme-range">
						<span>コントラスト</span>
						<output>{variant.contrast}</output>
						<input
							type="range"
							min="0"
							max="100"
							value={variant.contrast}
							style={{ "--theme-range-progress": `${variant.contrast}%` } as CSSProperties}
							onChange={(event) => updateVariant({ contrast: Number(event.currentTarget.value) })}
						/>
					</label>
				</>
			)}

			<div className="appearance-divider" />

			<div className="appearance-setting-row">
				<span className="appearance-row-label">コードのテーマ</span>
				<Select
					aria-label="コードのテーマ"
					value={settings.codeTheme}
					onChange={(value) => update({ codeTheme: value as Appearance["codeTheme"] })}
				>
					<option value="auto">画面に合わせる</option>
					<option value="dark">ダーク</option>
					<option value="light">ライト</option>
				</Select>
			</div>

			<label className="settings-toggle appearance-toggle-row">
				<span className="appearance-toggle-copy">
					<strong>サイドバーを半透明にする</strong>
					<span>背景をうっすら透過させて奥行きを出します</span>
				</span>
				<input
					type="checkbox"
					checked={settings.translucentSidebar}
					onChange={(event) => update({ translucentSidebar: event.currentTarget.checked })}
				/>
			</label>

			{message && (
				<p className="appearance-status-msg" role="status">
					{message}
				</p>
			)}
		</section>
	);
}
