import {useEffect, useState} from "react";
import {setVaultUnlockHandler} from "../http/defaultInstance";
import {resolveVaultUnlockWaiters} from "../utils/vaultLockedRetry.ts";
import {useVaultUnlockSync} from "../utils/useVaultUnlockSync.ts";
import VaultUnlockModal from "./VaultUnlockModal";

export default function GlobalVaultHandler() {
	const [unlockOpen, setUnlockOpen] = useState(false);
	useVaultUnlockSync({setUnlockOpen});

	useEffect(() => {
		setVaultUnlockHandler(() => {
			if (
				window.location.pathname === "/lan-upload" ||
				window.location.pathname === "/lan-receive"
			) {
				return;
			}
			setUnlockOpen(true);
		});
	}, []);

	return (
		<VaultUnlockModal
			open={unlockOpen}
			onCancel={() => {
				setUnlockOpen(false);
				resolveVaultUnlockWaiters(false);
			}}
			onUnlocked={() => setUnlockOpen(false)}
		/>
	);
}
