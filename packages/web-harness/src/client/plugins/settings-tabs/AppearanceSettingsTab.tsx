import { useEffect, useState } from "react";
import { HomeAppearance } from "../../HomeAppearance.tsx";
import type { HomeBackground } from "../../home-background.ts";
import { KeybindingSettings } from "../../KeybindingSettings.tsx";
import { NotificationPreference } from "../../NotificationPreference.tsx";

const APPEARANCE_SECTIONS = [
	["appearance-theme", "テーマ"],
	["appearance-font", "フォント"],
	["appearance-home", "ホーム画面"],
	["appearance-notify", "通知"],
	["appearance-keys", "キー割り当て"],
] as const;

export function AppearanceSettingsTab({
	active,
	scrollRoot,
	homeBackground,
	onHomeBackgroundChange,
}: {
	active: boolean;
	scrollRoot: HTMLElement | null;
	homeBackground?: HomeBackground;
	onHomeBackgroundChange: (next: HomeBackground | undefined) => void;
}) {
	const [activeSection, setActiveSection] = useState<string>(APPEARANCE_SECTIONS[0][0]);

	useEffect(() => {
		if (!active || !scrollRoot) return;
		const onScroll = () => {
			if (scrollRoot.scrollTop + scrollRoot.clientHeight >= scrollRoot.scrollHeight - 8) {
				setActiveSection(APPEARANCE_SECTIONS[APPEARANCE_SECTIONS.length - 1][0]);
				return;
			}
			const top = scrollRoot.getBoundingClientRect().top + 96;
			let current: string = APPEARANCE_SECTIONS[0][0];
			for (const [id] of APPEARANCE_SECTIONS) {
				const element = document.getElementById(id);
				if (element && element.getBoundingClientRect().top <= top) current = id;
			}
			setActiveSection(current);
		};
		scrollRoot.addEventListener("scroll", onScroll, { passive: true });
		onScroll();
		return () => scrollRoot.removeEventListener("scroll", onScroll);
	}, [active, scrollRoot]);

	return (
		<>
			<nav className="appearance-jump-nav" aria-label="外観セクションへ移動">
				{APPEARANCE_SECTIONS.map(([targetId, label]) => (
					<button
						key={targetId}
						type="button"
						aria-current={activeSection === targetId ? "true" : undefined}
						onClick={() => {
							setActiveSection(targetId);
							document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "start" });
						}}
					>
						{label}
					</button>
				))}
			</nav>
			<HomeAppearance background={homeBackground} onChange={onHomeBackgroundChange} />
			<NotificationPreference />
			<KeybindingSettings />
		</>
	);
}
