import {useEffect, useState} from "react";
import {setVaultUnlockHandler} from "../http/defaultInstance";
import VaultUnlockModal from "./VaultUnlockModal";

export default function GlobalVaultHandler() {
	const [unlockOpen, setUnlockOpen] = useState(false);

	useEffect(() => {
		setVaultUnlockHandler(() => {
			setUnlockOpen(true);
		});
	}, []);

	const handleUnlocked = () => {
		setUnlockOpen(false);
		// 解锁成功后，用户可以手动重试之前的操作
	};

	return (
		<VaultUnlockModal
			open={unlockOpen}
			onCancel={() => setUnlockOpen(false)}
			onUnlocked={handleUnlocked}
		/>
	);
}
