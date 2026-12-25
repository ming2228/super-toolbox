import localFiles from "../http/localFiles.ts";
import {usesLocalService} from "../http/serviceContext.ts";

let picking = false;

// Only the desktop app's built-in service shares the system dialog's filesystem.
export async function pickServerDirectory(
	onSelect: (path: string) => void | Promise<void>,
	browse: () => void,
): Promise<void> {
	if (!usesLocalService()) return browse();
	if (picking) return;
	picking = true;
	let response;
	try {
		response = await localFiles.pickHostDirectory();
	} catch {
		return browse();
	} finally {
		picking = false;
	}
	if (!response.success) return browse();
	if (response.result === null) return; // The user cancelled.
	if (typeof response.result !== "string" || !response.result.trim()) return browse();
	await onSelect(response.result);
}
