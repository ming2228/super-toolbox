import {BlobReader, BlobWriter, ZipWriter} from "@zip.js/zip.js";

// Only a multi-file batch needs the ZIP code. BlobReader and BlobWriter stream
// in browsers. A single ordered writer needs no per-entry staging buffers.
export class BatchZip {
 private writer = new ZipWriter(new BlobWriter("application/zip"), {
  level:0, useWebWorkers:false, bufferedWrite:false, dataDescriptor:true
 });

 add(name:string, blob:Blob, signal:AbortSignal) {
  return this.writer.add(name, new BlobReader(blob), {signal});
 }

 close() {
  return this.writer.close();
 }
}
