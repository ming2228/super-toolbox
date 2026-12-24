import {BlobReader, BlobWriter, ZipWriter} from "@zip.js/zip.js";
import {isDesktopApp} from "../http/apiBase.ts";
import {isLocalRunnerService} from "../http/serviceContext.ts";
import {isRootAccount} from "./userStorage.ts";
import {saveDownload} from "./saveDownload.ts";

export function batchDestination() {
 if (isDesktopApp()) return isLocalRunnerService() && isRootAccount() ? "directory" : "app";
 return isLocalRunnerService() ? "directory" : "browser";
}

export const batchByteLimit = 512 * 1024 * 1024;
export const batchLimitMessage = "本批文件超过 512 MiB，请分批处理";
const failureFile = "失败记录.txt";

// A server-provided name must never become a path inside the ZIP.
function leafName(raw: string) {
 let name = (raw.split(/[\\/]/).pop() || "").normalize("NFC")
  .replace(/[\x00-\x1f\x7f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, "_").trim().replace(/[. ]+$/, "") || "download";
 if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = "_" + name;
 const dot = name.lastIndexOf(".");
 const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
 const stem = ext ? name.slice(0, -ext.length) : name;
 let base = "", bytes = 0;
 for (const c of stem) {
  const code = c.codePointAt(0)!;
  bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
  if (bytes > 185) break;
  base += c;
 }
 return {base, ext};
}

type SaveFile = typeof saveDownload;

// A single final download also works on browsers that block repeated automatic downloads.
export class BatchOutput {
 private names = new Map<string, number>();
 private failures: string[] = [];
 private bytes = 0;
 private zip?: ZipWriter<Blob>;
 private single?: {name:string; blob:Blob};
 private signal: AbortSignal;
 private label: string;
 private multi: boolean;
 private save: SaveFile;
 private pending = Promise.resolve();
 private closed = false;

 constructor(total: number, label: string, signal: AbortSignal, save: SaveFile = saveDownload) {
  this.multi = total > 1;
  this.label = label;
  this.signal = signal;
  this.save = save;
  if (this.multi) this.names.set(failureFile, 1);
 }

 private unique(raw: string) {
  const {base, ext} = leafName(raw);
  const key = (base + ext).toLowerCase();
  let count = this.names.get(key) ?? 0;
  let name = base + ext;
  while (this.names.has(name.toLowerCase())) name = base + " (" + ++count + ")" + ext;
  this.names.set(key, count || 1);
  this.names.set(name.toLowerCase(), 1);
  return name;
 }

 async add(raw: string, blob: Blob) {
  this.signal.throwIfAborted();
  if (this.closed) throw Error("批处理已结束");
  if (this.bytes + blob.size > batchByteLimit) throw Error(batchLimitMessage);
  this.bytes += blob.size;
  const name = this.unique(raw);
  if (!this.multi) this.single = {name, blob};
  else {
   // Serialize writes while allowing network requests to run concurrently.
   this.pending = this.pending.then(async () => {
    this.signal.throwIfAborted();
    const zip = this.zip ??= new ZipWriter(new BlobWriter("application/zip"), {level:0, useWebWorkers:false});
    await zip.add(name, new BlobReader(blob), {signal:this.signal});
   });
   await this.pending;
  }
  return name;
 }

 fail(name: string, reason: string) {
  this.failures.push([name, reason].map(s => s.replace(/[\r\n\t]/g, " ")).join("\t"));
 }

 async finish(): Promise<"browser"|"saved"|"empty"> {
  this.closed = true;
  await this.pending;
  this.signal.throwIfAborted();
  let file = this.single;
  if (this.zip) {
   if (this.failures.length) {
    const log = new Blob(["\ufeff", this.failures.join("\r\n")], {type:"text/plain;charset=utf-8"});
    await this.zip.add(failureFile, new BlobReader(log), {signal:this.signal});
   }
   const blob = await this.zip.close();
   this.zip = undefined;
   file = {name:this.label + "-" + Date.now() + ".zip", blob};
  }
  this.signal.throwIfAborted();
  if (!file) return "empty";
  const result = await this.save(file.blob, file.name, "download");
  this.single = undefined;
  if (result === "failed") throw Error("保存文件失败，请检查客户端下载目录");
  return result;
 }

 async abort() {
  this.closed = true;
  this.single = undefined;
  await this.pending.catch(() => {});
  try { await this.zip?.close(); } catch { /* discard interrupted ZIP */ }
  this.zip = undefined;
 }
}
