import { useCallback, useState } from "react";

export interface PluginHostOverlayState {
	readonly workOpen: boolean;
	readonly openWork: () => void;
	readonly closeWork: () => void;
	readonly layoutSwitcherOpen: boolean;
	readonly toggleLayoutSwitcher: () => void;
	readonly closeLayoutSwitcher: () => void;
	readonly importOpen: boolean;
	readonly openImport: () => void;
	readonly closeImport: () => void;
}

export function usePluginHostState(): PluginHostOverlayState {
	const [workOpen, setWorkOpen] = useState(false);
	const [layoutSwitcherOpen, setLayoutSwitcherOpen] = useState(false);
	const [importOpen, setImportOpen] = useState(false);

	const openWork = useCallback(() => setWorkOpen(true), []);
	const closeWork = useCallback(() => setWorkOpen(false), []);
	const toggleLayoutSwitcher = useCallback(() => setLayoutSwitcherOpen((value) => !value), []);
	const closeLayoutSwitcher = useCallback(() => setLayoutSwitcherOpen(false), []);
	const openImport = useCallback(() => setImportOpen(true), []);
	const closeImport = useCallback(() => setImportOpen(false), []);

	return {
		workOpen,
		openWork,
		closeWork,
		layoutSwitcherOpen,
		toggleLayoutSwitcher,
		closeLayoutSwitcher,
		importOpen,
		openImport,
		closeImport,
	};
}
