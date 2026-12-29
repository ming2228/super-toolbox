import {extractDownloadUrls, type DownloadFile, type DownloadJob, type DownloadLog} from "../../../shared/batchDownload.ts";
import {BatchOutput, batchByteLimit, batchLimitMessage} from "./batchOutput.ts";
import {randomId} from "./randomId.ts";

function responseName(response: Response, url: string) {
 const header = response.headers.get("content-disposition") ?? "";
 const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(header)?.[1];
 const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(header);
 const raw = encoded || plain?.[1] || plain?.[2] || new URL(response.url || url).pathname.split("/").pop() || "download";
 try {return decodeURIComponent(raw.trim());} catch {return raw;}
}

type ClientJob = DownloadJob & {speed:number; packaging:boolean};

export async function clientDownload(input:string, concurrency:number, signal:AbortSignal, update:(job:ClientJob)=>void) {
 signal.throwIfAborted();
 if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) throw Error("并发数量必须为 1 到 10");
 if (new Blob([input]).size > 2 * 1024 * 1024) throw Error("请输入不超过 2 MiB 的链接或 JSON 文本");
 const urls = extractDownloadUrls(input);
 if (!urls.length || urls.length > 5000) throw Error("每批需要 1 至 5000 个有效链接");
 const files: DownloadFile[] = urls.map((url,i) => ({id:String(i), url, bytes:0, status:"pending"}));
 const job: ClientJob = {id:randomId(),status:"running",outputDirectory:"",concurrency,files,logs:[],total:files.length,
  processed:0,failed:0,succeeded:0,cancelRequested:false,speed:0,packaging:false};
 const output = new BatchOutput(job.total, "批量下载", signal);
 let next = 0, reserved = 0, transferred = 0, lastBytes = 0, lastTime = performance.now();
 const running = new Set<DownloadFile>();
 let visibleLogs: DownloadLog[] = [];
 let logsChanged = false;
 function log(level:DownloadLog["level"],message:string) {
  logsChanged = true;
  job.logs.push({time:Date.now(),level,message});
  if (job.logs.length > 500) job.logs.shift();
 }
 function publish() {
  const now = performance.now();
  if (now-lastTime >= 500) {
   job.speed = Math.round((transferred-lastBytes)*1000/(now-lastTime));
   lastBytes = transferred;
   lastTime = now;
  }
  if (logsChanged) {
   visibleLogs = job.logs.slice();
   logsChanged = false;
  }
  // The progress panel only needs active transfers. Keep full terminal details for errors/cancellations.
  const snapshot = job.status === "running" ? Array.from(running, file => ({...file})) : files;
  update({...job, files:snapshot, logs:visibleLogs});
 }
 async function fetchFile(file: DownloadFile) {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  signal.addEventListener("abort", stop, {once:true});
  const timer = setTimeout(() => ctl.abort(), 300000);
  try {
   // Never send toolbox credentials or cookies to a pasted URL.
   const response = await fetch(file.url, {signal:ctl.signal,credentials:"omit",referrerPolicy:"no-referrer",mode:"cors"});
   if (!response.ok) throw Error("HTTP " + response.status);
   const length = Number(response.headers.get("content-length"));
   if (length > 0 && !response.headers.has("content-encoding")) {
    file.totalBytes = length;
    if (length > batchByteLimit - reserved) throw Error(batchLimitMessage);
   }
   // Account decoded bytes as they arrive, even without a reliable Content-Length.
   // Let the browser spool the response instead of retaining every ArrayBuffer
   // alongside a second full copy made by the Blob constructor.

   const parts: Blob[] = [];
   const chunks: BlobPart[] = [];
   let buffered = 0;
   const reader = response.body?.getReader();
   while (reader) {
    const {value,done} = await reader.read();
    if (done) break;
    if (reserved + value.byteLength > batchByteLimit) throw Error(batchLimitMessage);
    reserved += value.byteLength;
    transferred += value.byteLength;
    file.bytes += value.byteLength;
    buffered += value.byteLength;
    chunks.push(value);
    if (buffered >= 2 * 1024 * 1024) {
     parts.push(new Blob(chunks));
     buffered = 0; chunks.length = 0;
    }
   }
   const blob = new Blob([...parts,...chunks],{type:response.headers.get("content-type") || "application/octet-stream"});
   return {name:responseName(response,file.url),blob};
  } catch (error) {
   if (ctl.signal.aborted) throw Error("下载超时");
   if (error instanceof TypeError) throw Error("无法读取文件，请检查网络或源站的跨域访问权限（CORS）");
   throw error;
  } finally {
   clearTimeout(timer);
   signal.removeEventListener("abort",stop);
   ctl.abort();
  }
 }
 async function worker() {
  while (next < files.length && !signal.aborted) {
   const file = files[next++];
   file.status = "running";
   running.add(file);
   try {
    const {name,blob} = await fetchFile(file);
    file.outputName = await output.add(name,blob);
    file.status = "completed";
    job.succeeded++;
    log("success", "已读取 " + file.outputName);
   } catch (err) {
    if (signal.aborted) return;
    reserved -= file.bytes;
    file.status = "failed";
    file.error = err instanceof Error ? err.message : "下载失败";
    output.fail(file.url,file.error);
    job.failed++;
    log("error", file.url + " · " + file.error);
   } finally {
    running.delete(file);
   }
   job.processed++;
  }
 }
 log("info","客户端直接下载 " + files.length + " 个链接");
 const workers = Array.from({length:Math.min(concurrency, files.length)},worker);
 publish();
 const timer = setInterval(publish,200);
 try {
  await Promise.all(workers);
  signal.throwIfAborted();
  job.packaging = job.total > 1 && job.succeeded > 0;
  publish();
  const result = await output.finish();
  if (result === "empty") throw Error("所有链接均下载失败，未生成文件。请查看下载日志。");
  log("success", (result === "saved" ? "已保存到客户端" : "已发起浏览器下载") + (job.failed ? "，ZIP 中包含失败记录.txt" : ""));
  job.status = "completed";
 } catch (error) {
  await output.abort();
  if (signal.aborted) {
   for (const file of files) if (file.status === "running" || file.status === "pending") file.status = "cancelled";
   job.status = "cancelled";
   log("info","已取消，未生成文件");
  } else {
   job.status = "completed";
   throw error;
  }
 } finally {
  clearInterval(timer);
  job.packaging = false;
  publish();
 }
}
