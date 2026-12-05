import { type RefObject, useLayoutEffect, useState } from "react";

export function pickerPlacement(above: number, below: number, preferBelow: boolean, preferredMax: number) {
	const preferred = preferBelow ? below : above;
	const alternate = preferBelow ? above : below;
	const useBelow = preferred >= 180 || preferred >= alternate ? preferBelow : !preferBelow;
	const available = useBelow ? below : above;
	return { below: useBelow, maxHeight: Math.max(120, Math.min(preferredMax, available)) };
}

export function usePickerPlacement(
	panel: RefObject<HTMLDivElement | null>,
	preferBelow: boolean,
	preferredMax: number,
) {
	const [placement, setPlacement] = useState({ below: preferBelow, maxHeight: preferredMax });
	useLayoutEffect(() => {
		const anchor = panel.current?.closest<HTMLElement>(".command-picker-anchor");
		if (!anchor) return;
		const viewport = window.visualViewport;
		const measure = () => {
			const bounds = anchor.getBoundingClientRect();
			const top = viewport?.offsetTop ?? 0;
			const bottom = top + (viewport?.height ?? window.innerHeight);
			const next = pickerPlacement(bounds.top - top - 16, bottom - bounds.bottom - 16, preferBelow, preferredMax);
			setPlacement((previous) =>
				previous.below === next.below && previous.maxHeight === next.maxHeight ? previous : next,
			);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(anchor);
		window.addEventListener("resize", measure);
		viewport?.addEventListener("resize", measure);
		viewport?.addEventListener("scroll", measure);
		document.addEventListener("scroll", measure, true);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", measure);
			viewport?.removeEventListener("resize", measure);
			viewport?.removeEventListener("scroll", measure);
			document.removeEventListener("scroll", measure, true);
		};
	}, [panel, preferBelow, preferredMax]);
	return placement;
}
