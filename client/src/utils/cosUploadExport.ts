export type CosUploadExportStatus = "pending" | "uploading" | "success" | "error";

export type CosUploadExportSource = {
	fileName: string;
	status: CosUploadExportStatus;
	url?: string;
};

export type CosUploadExportRow = {
	fileName: string;
	uploadSuccess: boolean;
	url: string;
};

export function buildCosUploadExportResults(files: CosUploadExportSource[]): CosUploadExportRow[] {
	return files
		.filter((file) => file.status === "success" || file.status === "error")
		.map((file) => ({
			fileName: file.fileName,
			uploadSuccess: file.status === "success",
			url: file.url ?? ""
		}));
}
