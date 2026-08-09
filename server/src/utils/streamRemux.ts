import {type ChildProcessByStdio, spawn} from "child_process";
import type {Readable} from "stream";
import {resolveFfmpegBin} from "./extractVideoFrame.js";

/** 需要边转边播（管道 remux → fMP4）的扩展名 */
export const REMUX_EXTS = new Set([".flv"]);

export function needsRemux(filePath: string): boolean {
	const i = filePath.lastIndexOf(".");
	if (i < 0) return false;
	return REMUX_EXTS.has(filePath.slice(i).toLowerCase());
}

export type RemuxProcess = ChildProcessByStdio<null, Readable, Readable>;

/**
 * FLV 等 → fragmented MP4，stdout 管道输出，不写磁盘。
 * startSec>0 时在输入侧 -ss（尽快起播/续播）。
 */
export function spawnRemuxToFmp4(videoAbsPath: string, startSec = 0): RemuxProcess {
	const ffmpeg = resolveFfmpegBin();
	const args: string[] = ["-hide_banner", "-loglevel", "error"];
	if (startSec > 0.25) {
		args.push("-ss", String(startSec));
	}
	args.push(
		"-i",
		videoAbsPath,
		"-c",
		"copy",
		"-movflags",
		"frag_keyframe+empty_moov+default_base_moof",
		"-f",
		"mp4",
		"pipe:1"
	);
	return spawn(ffmpeg, args, {
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"]
	});
}
