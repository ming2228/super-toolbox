import path from "path";

const VIDEO_EXT = new Set([
	".mp4",
	".webm",
	".mkv",
	".avi",
	".mov",
	".m4v",
	".ts",
	".flv",
	".wmv",
	".mpg",
	".mpeg"
]);

const IMAGE_EXT = new Set([
	".jpg",
	".jpeg",
	".png",
	".gif",
	".webp",
	".bmp",
	".svg"
]);

export function isVideo(filePath: string): boolean {
	return VIDEO_EXT.has(path.extname(filePath).toLowerCase());
}

export function isImage(filePath: string): boolean {
	return IMAGE_EXT.has(path.extname(filePath).toLowerCase());
}
