import {BrowserRouter, Navigate, Routes, Route} from "react-router-dom";
import AppLayout from "./layout/AppLayout";
import LanShareBrowsePage from "./pages/LanShareBrowsePage";
import LanReceivePage from "./pages/LanReceivePage";
import type {Session} from "./http/accounts.ts";

export function AppRoutes({account}: {account?: Session}) {
	return (
		<BrowserRouter>
			<Routes>
				<Route path="/lan-upload" element={<LanReceivePage />} />
				<Route path="/lan-receive" element={<Navigate to="/lan-upload" replace />} />
				<Route path="/share/:project/*" element={<LanShareBrowsePage />} />
				<Route path="/share/:project" element={<LanShareBrowsePage />} />
				{account && <Route path="*" element={<AppLayout account={account} />} />}
			</Routes>
		</BrowserRouter>
	);
}
