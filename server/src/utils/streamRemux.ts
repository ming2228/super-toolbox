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
export async function probePlaybackInfo(videoAbsPath: string, signal?: AbortSignal) {
	const ffmpeg = resolveFfmpegBin();
	// ffmpeg -i reads stream headers without decoding the whole file; no separate ffprobe dependency.
	const info = await new Promise<string>((resolve, reject) => {
		const probe = spawn(ffmpeg, ["-hide_banner", "-i", videoAbsPath], {windowsHide: true, signal});
		let stderr = "";
		const timeout = setTimeout(() => { probe.kill(); reject(new Error("读取视频编码超时")); }, 15000);
		probe.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-32000); });
		probe.on("error", err => { clearTimeout(timeout); reject(new Error(`无法启动 FFmpeg：${err.message}`)); });
		probe.on("close", () => {
			clearTimeout(timeout);
			if (!/Video:/.test(stderr)) reject(new Error(`无法读取视频：${stderr.slice(-600)}`));
			else resolve(stderr);
		});
	});
	const duration = info.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
	return {
		copyVideo: /Video: h264\b[^\r\n]*\byuv420p\b/.test(info),
		copyAudio: /Audio: aac\b/.test(info),
		duration: duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : null
	};
}

/** Compatible FLV streams are copied; older codecs are transcoded to H.264/AAC. */
export async function spawnRemuxToFmp4(videoAbsPath: string, startSec = 0, forceTranscode = false, signal?: AbortSignal): Promise<RemuxProcess> {
	const ffmpeg = resolveFfmpegBin();
	const info = await probePlaybackInfo(videoAbsPath, signal);
	const seeking = startSec > 0.25;
	// Stream-copy seeks may restart at the preceding keyframe and corrupt absolute progress.
	const copyVideo = !forceTranscode && !seeking && info.copyVideo;
	// Copied AAC retains pre-seek packets while video discards them. In fMP4 this
	// replays old audio and leaves a timestamp gap after the first video frame.
	const copyAudio = !forceTranscode && !seeking && info.copyAudio;
	const args: string[] = ["-hide_banner", "-loglevel", "error"];
	if (seeking) {
		args.push("-ss", String(startSec));
	}
	args.push(
		"-i",
		videoAbsPath,
		"-map", "0:v:0", "-map", "0:a:0?",
		"-c:v", copyVideo ? "copy" : "libx264",
		...(!copyVideo ? ["-preset", "veryfast", "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2"] : []),
		"-c:a", copyAudio ? "copy" : "aac",
		...(!copyAudio ? ["-b:a", "128k"] : []),
		"-movflags",
		"frag_keyframe+empty_moov+default_base_moof",
		"-frag_duration", "1000000",
		"-f",
		"mp4",
		"pipe:1"
	);
	return spawn(ffmpeg, args, {
		windowsHide: true,
		signal,
		stdio: ["ignore", "pipe", "pipe"]
	});
}
