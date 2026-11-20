import assert from 'node:assert/strict';
import {test} from 'node:test';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import sharp from 'sharp';
import {imageToolsRoutes} from '../src/routes/imageTools.ts';

test('reference endpoint returns exact source colors and RGBA previews for batch rules', async () => {
 const app=Fastify(); await app.register(multipart); await app.register(imageToolsRoutes,{prefix:'/imageTools'});
 const raw=Buffer.from([23,64,178,128, 23,64,178,255]);
 try {
  for(const format of ['png','tiff'] as const) {
   const encoder=sharp(raw,{raw:{width:2,height:1,channels:4}});
   const bytes=await (format==='tiff'?encoder.tiff({compression:'none'}):encoder.png()).toBuffer();
   const payload=Buffer.concat([Buffer.from('--reference-test\r\nContent-Disposition: form-data; name="file"; filename="icon.'+format+'"\r\nContent-Type: application/octet-stream\r\n\r\n'),bytes,Buffer.from('\r\n--reference-test--\r\n')]);
   const result=(await app.inject({method:'POST',url:'/imageTools/colors/preview',headers:{'content-type':'multipart/form-data; boundary=reference-test'},payload})).json();
   assert.equal(result.code,200); assert.deepEqual(result.result.palette.colors.map((entry:{color:string})=>entry.color),['#1740b2']);
   assert.deepEqual(result.result.preview,{width:2,height:1,data:[...raw]});
  }
  const invalid=Buffer.from('--reference-test\r\nContent-Disposition: form-data; name="file"; filename="bad.png"\r\nContent-Type: image/png\r\n\r\ninvalid\r\n--reference-test--\r\n');
  const result=(await app.inject({method:'POST',url:'/imageTools/colors/preview',headers:{'content-type':'multipart/form-data; boundary=reference-test'},payload:invalid})).json();
  assert.equal(result.code,400);
 } finally {await app.close();}
});
