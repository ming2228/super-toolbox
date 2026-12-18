import {BrowserRouter, Navigate, Routes, Route} from "react-router-dom";
import AppLayout from "./layout/AppLayout";
import LanShareBrowsePage from "./pages/LanShareBrowsePage";
import LanReceivePage from "./pages/LanReceivePage";
import GlobalVaultHandler from "./components/GlobalVaultHandler";
import type {Session} from "./http/accounts.ts";

export function AppRoutes({account}: {account?: Session}) {
	return (
		<>
			<GlobalVaultHandler />
			<BrowserRouter>
				<Routes>
					<Route path="/lan-upload" element={<LanReceivePage />} />
					<Route path="/lan-receive" element={<Navigate to="/lan-upload" replace />} />
					<Route path="/share/:project/*" element={<LanShareBrowsePage />} />
					<Route path="/share/:project" element={<LanShareBrowsePage />} />
					<Route path="*" element={<AppLayout account={account} />} />
				</Routes>
			</BrowserRouter>
		</>
	);
}
