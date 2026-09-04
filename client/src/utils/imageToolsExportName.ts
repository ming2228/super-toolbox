import type {ExportFormat} from "./imageToolsTypes.ts";

const EXT: Record<ExportFormat, string> = {jpeg: ".jpg", png: ".png", webp: ".webp"};

export function exportDownloadFileName(originalName: string, format: ExportFormat): string {
	const base = originalName.replace(/\.[^./\\]+$/, "");
	const stem = base.length > 0 ? base : originalName;
	return stem + EXT[format];
}
