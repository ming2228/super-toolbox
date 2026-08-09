import {spawn} from "child_process";
import fs from "fs";
import path from "path";
import {createRequire} from "module";

const require = createRequire(import.meta.url);

export function resolveFfmpegBin(): string {
	const fromEnv = process.env.FFMPEG_PATH?.trim();
	if (fromEnv && fs.existsSync(fromEnv)) {
		return fromEnv;
	}
	try {
		const staticPath = require("ffmpeg-static") as string | null;
		if (staticPath && fs.existsSync(staticPath)) {
			return staticPath;
		}
	} catch {
		// optional
	}
	return "ffmpeg";
}

/**
 * 在指定秒数抽取一帧，输出 JPEG。
 * 使用 -ss 在 -i 前做输入 seek，速度快；失败时再试输出侧 seek。
 */
export function extractVideoFrame(input: {
	videoAbsPath: string;
	positionSec: number;
	outputJpgPath: string;
}): Promise<void> {
	const ffmpeg = resolveFfmpegBin();
	const pos = Math.max(0, input.positionSec);
	const outDir = path.dirname(input.outputJpgPath);
	fs.mkdirSync(outDir, {recursive: true});

	const run = (args: string[]) =>
		new Promise<void>((resolve, reject) => {
			const child = spawn(ffmpeg, args, {windowsHide: true});
			let stderr = "";
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			child.on("error", (err) => {
				reject(
					Object.assign(
						new Error(`无法启动 ffmpeg（${ffmpeg}）：${err.message}`),
						{statusCode: 500}
					)
				);
			});
			child.on("close", (code) => {
				if (code === 0 && fs.existsSync(input.outputJpgPath)) {
					resolve();
					return;
				}
				reject(
					Object.assign(new Error(`ffmpeg 抽帧失败：${stderr.slice(-400) || `exit ${code}`}`), {
						statusCode: 500
					})
				);
			});
		});

	const commonOut = ["-frames:v", "1", "-q:v", "3", "-y", input.outputJpgPath];

	return run(["-ss", String(pos), "-i", input.videoAbsPath, ...commonOut]).catch(() =>
		run(["-i", input.videoAbsPath, "-ss", String(pos), ...commonOut])
	);
}
