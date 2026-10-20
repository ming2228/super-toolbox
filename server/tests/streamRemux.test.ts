import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp, readFile, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {resolveFfmpegBin} from "../src/utils/extractVideoFrame.ts";
import {spawnRemuxToFmp4} from "../src/utils/streamRemux.ts";
import * as remux from "../src/utils/streamRemux.ts";

function run(args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(resolveFfmpegBin(), args, {windowsHide: true});
		let stderr = "";
		child.stderr.on("data", chunk => { stderr += chunk.toString(); });
		child.on("error", reject);
		child.on("close", code => code === 0 ? resolve(stderr) : reject(new Error(stderr)));
	});
}

for (const codec of ["flv1", "h264"] as const) {
	test(`FLV ${codec} produces a decodable browser-compatible MP4, including seek`, async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "node-tools-flv-"));
		try {
			const input = path.join(dir, "source.flv");
			await run(["-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", codec === "h264" ? "libx264" : "flv", "-pix_fmt", "yuv420p", "-c:a", "libmp3lame", input]);
			assert.ok(Math.abs((await remux.probePlaybackInfo(input)).duration! - 2) < 0.5, "original duration is available before streaming");
			const child = await spawnRemuxToFmp4(input, 0.5);
			const chunks: Buffer[] = [];
			let stderr = "";
			child.stdout.on("data", chunk => chunks.push(chunk));
			child.stderr.on("data", chunk => { stderr += chunk.toString(); });
			const code = await new Promise<number | null>((resolve, reject) => {
				child.on("error", reject);
				child.on("close", resolve);
			});
			assert.equal(code, 0, stderr);
			const output = path.join(dir, "output.mp4");
			await writeFile(output, Buffer.concat(chunks));
			const info = await run(["-i", output, "-f", "null", "-"]);
			assert.match(info, /Video: h264/);
			assert.match(info, /Audio: aac/);
			assert.ok((await remux.probePlaybackInfo(output)).duration! < 1.9, "seeking does not replay the previous keyframe segment");
			assert.ok((await readFile(output)).length > 1000);
		} finally {
			await rm(dir, {recursive: true, force: true});
		}
	});

	test(`FLV ${codec} with AAC seeks without replaying audio or freezing the first video frame`, async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "node-tools-flv-seek-"));
		try {
			const input = path.join(dir, "long-gop.flv");
			await run(["-f", "lavfi", "-i", "testsrc2=size=160x120:rate=25", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "12", "-c:v", codec === "h264" ? "libx264" : "flv", "-g", "250", "-keyint_min", "250", "-sc_threshold", "0", "-c:a", "aac", input]);
			const child = await spawnRemuxToFmp4(input, 7.3);
			const chunks: Buffer[] = [];
			let stderr = "";
			child.stdout.on("data", chunk => chunks.push(chunk));
			child.stderr.on("data", chunk => { stderr += chunk.toString(); });
			const code = await new Promise<number | null>((resolve, reject) => {
				child.on("error", reject);
				child.on("close", resolve);
			});
			assert.equal(code, 0, stderr);
			const output = path.join(dir, "seek.mp4");
			await writeFile(output, Buffer.concat(chunks));
			const decoded = await run(["-i", output, "-vf", "showinfo", "-af", "ashowinfo", "-f", "null", "-"]);
			const videoTimes = [...decoded.matchAll(/\[Parsed_showinfo_[^\]]+\]\s+n:\s*\d+\s+pts:.*?pts_time:([\d.+-]+)/g)].map(match => Number(match[1]));
			const audioStart = Number(decoded.match(/\[Parsed_ashowinfo_[^\]]+\] n:0 .*?pts_time:([\d.+-]+)/)?.[1]);
			assert.ok(videoTimes.length >= 2, "seek produces multiple decoded video frames");
			assert.ok(videoTimes[1] - videoTimes[0] < 0.12, `first video frame must not freeze: gap=${videoTimes[1] - videoTimes[0]}s`);
			assert.ok(Math.abs(videoTimes[0] - audioStart) < 0.12, "audio and video start together");
			const duration = (await remux.probePlaybackInfo(output)).duration!;
			assert.ok(duration > 4.5 && duration < 5, `only the remaining timeline is played, got ${duration}s`);
		} finally {
			await rm(dir, {recursive: true, force: true});
		}
	});
}
