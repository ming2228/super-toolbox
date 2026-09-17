import {useEffect, useRef, type Dispatch, type SetStateAction} from "react";
import {resolveUnlockOpenAfterExternalChange, type VaultUnlockGateStatus} from "./vaultLocked.ts";
import {subscribeVaultStatusChanged} from "./vaultStatusSync.ts";

type Options = {
	setUnlockOpen: Dispatch<SetStateAction<boolean>>;
	refreshStatus?: () => Promise<VaultUnlockGateStatus>;
	onUnlocked?: () => void;
};

export function useVaultUnlockSync({setUnlockOpen, refreshStatus, onUnlocked}: Options): void {
	const refreshRef = useRef(refreshStatus);
	const onUnlockedRef = useRef(onUnlocked);
	refreshRef.current = refreshStatus;
	onUnlockedRef.current = onUnlocked;

	useEffect(() => {
		return subscribeVaultStatusChanged(() => {
			const refresh = refreshRef.current;
			if (!refresh) {
				setUnlockOpen(false);
				onUnlockedRef.current?.();
				return;
			}
			void refresh().then((status) => {
				setUnlockOpen((open) =>
					resolveUnlockOpenAfterExternalChange(open, {kind: "fetched", status})
				);
			});
		});
	}, [setUnlockOpen]);
}
