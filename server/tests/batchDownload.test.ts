import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {extractDownloadUrls} from '../../shared/batchDownload.js';
import {BatchDownloadManager} from '../src/utils/batchDownloadJobs.js';
import {batchDownloadRoutes} from '../src/routes/batchDownload.js';

async function waitUntil(predicate: () => boolean) {
 const end = Date.now() + 3000;
 while (!predicate() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
 assert.ok(predicate(), 'expected condition before timeout');
}

async function gatedDownloads(run: (manager: BatchDownloadManager, base: string, directory: string, responses: import('node:http').ServerResponse[]) => Promise<void>) {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'node-tools-concurrent-test-'));
 const responses: import('node:http').ServerResponse[] = [];
 const server = createServer((_request, response) => {
  responses.push(response); response.writeHead(200); response.write('partial');
 });
 await new Promise<void>((resolve, reject) => {server.once('error', reject); server.listen(0, '127.0.0.1', resolve);});
 const address = server.address(); assert.ok(address && typeof address !== 'string');
 try {await run(new BatchDownloadManager(), 'http://127.0.0.1:' + address.port, directory, responses);}
 finally {
  for (const response of responses) response.end('done');
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(directory, {recursive: true, force: true});
 }
}

for (const concurrency of [undefined, 1, 10]) {
 test('bounds live HTTP downloads to ' + (concurrency ?? 'default 5') + ' and refills free slots', () => gatedDownloads(async (manager, base, directory, responses) => {
  const expected = concurrency ?? 5;
  const input = Array.from({length: 12}, (_, index) => base + '/file-' + index).join(',');
  const created = await manager.create(input, directory, concurrency);
  assert.equal(created.concurrency, expected);
  await waitUntil(() => responses.length === expected && manager.get(created.id).files.filter(file => file.bytes > 0).length === expected);
  const held = manager.get(created.id);
  assert.equal(held.files.filter(file => file.status === 'running').length, expected);
  assert.equal(held.files.filter(file => file.status === 'pending').length, 12 - expected);
  responses[0].end('done');
  await waitUntil(() => responses.length === expected + 1);
  assert.equal(manager.get(created.id).files.filter(file => file.status === 'running').length, expected);
  while (manager.get(created.id).processed < 12) {
   for (const response of responses) if (!response.writableEnded) response.end('done');
   await new Promise(resolve => setTimeout(resolve, 10));
  }
  const job = await finished(manager, created.id);
  assert.equal(job.succeeded, 12); assert.equal(job.failed, 0);
  assert.equal((await readdir(directory)).length, 12);
 }));
}

test('cancels all concurrent transfers and removes all partial output before finishing', () => gatedDownloads(async (manager, base, directory, responses) => {
 const created = await manager.create(Array.from({length: 8}, (_, index) => base + '/held-' + index).join(','), directory, 3);
 await waitUntil(() => responses.length === 3 && manager.get(created.id).files.filter(file => file.bytes > 0).length === 3);
 manager.cancel(created.id);
 const job = await finished(manager, created.id);
 assert.equal(job.status, 'cancelled');
 assert.equal(job.succeeded, 0); assert.equal(job.failed, 0);
 assert.ok(job.files.every(file => file.status === 'cancelled'));
 assert.equal(responses.length, 3);
 assert.deepEqual(await readdir(directory), []);
}));

test('rejects invalid concurrency at the API boundary and accepts an explicit value', () => fixture(async (manager, base, directory) => {
 const app = Fastify(); await app.register(batchDownloadRoutes, {prefix: '/batchDownload', manager});
 try {
  for (const concurrency of [0, 11, 1.5, '5', null, true]) {
   const result = (await app.inject({method: 'POST', url: '/batchDownload/jobs', payload: {input: base + '/file.txt', outputDirectory: directory, concurrency}})).json();
   assert.equal(result.code, 400); assert.match(result.message, /并发/);
  }
  const result = (await app.inject({method: 'POST', url: '/batchDownload/jobs', payload: {input: base + '/file.txt', outputDirectory: directory, concurrency: 4}})).json();
  assert.equal(result.code, 200); assert.equal(result.result.concurrency, 4);
  await finished(manager, result.result.id);
 } finally {await app.close();}
}));

test('extracts comma/newline links and ignores non HTTP protocols', () => {
 assert.deepEqual(extractDownloadUrls('https://example.com/a, http://example.com/b\nftp://example.com/c, aa, https://example.com/a'),
  ['https://example.com/a', 'http://example.com/b', 'https://example.com/a']);
});

test('recurses through JSON keys, arrays, objects and encoded JSON strings', () => {
 const json = {'https://example.com/key': [{a: 'https://example.com/a?ids=1,2'}, 'http://example.com/b'], nested: JSON.stringify({c: 'https://example.com/c'}), ignored: [false, null, 42, 'ftp://example.com/file']};
 const expected = ['https://example.com/key', 'https://example.com/a?ids=1,2', 'http://example.com/b', 'https://example.com/c'];
 assert.deepEqual(extractDownloadUrls(JSON.stringify(json)), expected);
 assert.deepEqual(extractDownloadUrls(JSON.stringify(JSON.stringify(json))), expected);
 assert.deepEqual(extractDownloadUrls('["https:\\/\\/example.com/a", "https://example.com/b"]'), ['https://example.com/a', 'https://example.com/b']);
});

test('best effort malformed JSON extraction and validation', () => {
 assert.deepEqual(extractDownloadUrls('{"a:"https://example.com/a", "b": "http://example.com/b"}'), ['https://example.com/a', 'http://example.com/b']);
 assert.deepEqual(extractDownloadUrls('"{\\"a\\":\\"https://example.com/a\\"}"'), ['https://example.com/a']);
 assert.deepEqual(extractDownloadUrls('https://, http://, no urls'), []);
});

test('preserves IPv6 hosts and bracketed query parameters in plain URLs', () => {
 assert.deepEqual(extractDownloadUrls('http://[::1]:8080/a,https://example.com/file?items[0]=a'), ['http://[::1]:8080/a', 'https://example.com/file?items[0]=a']);
});

test('extracts links from deeply nested JSON without silently dropping them', () => {
 let input = '"https://example.com/deep"';
 for (let index = 0; index < 100; index++) input = '{"nested":' + input + '}';
 assert.deepEqual(extractDownloadUrls(input), ['https://example.com/deep']);
});

test('preserves a complete JSON URL even when its query includes comma-separated URLs', () => {
 const url = 'https://example.com/merge?urls=https://a.example/a,https://b.example/b';
 assert.deepEqual(extractDownloadUrls(JSON.stringify({url})), [url]);
});

test('preserves apostrophes inside URLs while allowing quotes around text links', () => {
 const url = "https://example.com/O'Brien.pdf";
 assert.deepEqual(extractDownloadUrls(url), [url]);
 assert.deepEqual(extractDownloadUrls(JSON.stringify({description: 'Download ' + url + ' now'})), [url]);
 assert.deepEqual(extractDownloadUrls("'" + url + "', 'https://example.com/b'"), [url, 'https://example.com/b']);
});

async function fixture(run: (manager: BatchDownloadManager, base: string, directory: string) => Promise<void>, timeoutMs = 3000) {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'node-tools-download-test-'));
 const server = createServer((req, res) => {
  if (req.url === '/redirect') {res.writeHead(302, {location: '/file.txt'}); res.end(); return;}
  if (req.url === '/missing') {res.writeHead(404); res.end('missing'); return;}
  if (req.url === '/slow') {res.writeHead(200); res.write('part'); return;}
  if (req.url === '/broken') {res.writeHead(200, {'content-length': '100'}); res.write('short'); setTimeout(() => res.destroy(), 20); return;}
  if (req.url === '/named') res.setHeader('content-disposition', "attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95.txt");
  if (req.url === '/unsafe') res.setHeader('content-disposition', 'attachment; filename="../../escape.txt"');
  res.end('downloaded');
 });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const address = server.address(); assert.ok(address && typeof address !== 'string');
 try {await run(new BatchDownloadManager({timeoutMs}), `http://127.0.0.1:${address.port}`, directory);}
 finally {server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, {recursive: true, force: true});}
}

async function finished(manager: BatchDownloadManager, id: string) {
 const end = Date.now() + 5000;
 while (Date.now() < end) {
  const job = manager.get(id);
  if (job.status === 'completed' || job.status === 'cancelled') return job;
  await new Promise(resolve => setTimeout(resolve, 10));
 }
 assert.fail('download task did not finish');
}

test('downloads files, follows redirects, preserves existing names and continues after failure', () => fixture(async (manager, base, directory) => {
 await writeFile(path.join(directory, 'file.txt'), 'existing');
 const created = await manager.create(`${base}/file.txt,${base}/missing,${base}/redirect,${base}/named,${base}/unsafe`, directory);
 const job = await finished(manager, created.id);
 assert.equal(job.succeeded, 4); assert.equal(job.failed, 1); assert.equal(job.processed, 5);
 assert.equal(await readFile(path.join(directory, 'file.txt'), 'utf8'), 'existing');
 assert.equal(await readFile(path.join(directory, 'file_1.txt'), 'utf8'), 'downloaded');
 assert.equal(await readFile(path.join(directory, 'file_2.txt'), 'utf8'), 'downloaded');
 assert.equal(await readFile(path.join(directory, '测试.txt'), 'utf8'), 'downloaded');
 assert.equal(await readFile(path.join(directory, 'escape.txt'), 'utf8'), 'downloaded');
 assert.match(job.files[1].error!, /404/);
 assert.ok(job.logs.some(log => log.level === 'error'));
 assert.equal(job.files[0].bytes, 10);
}));

test('cancellation aborts active download, removes partial file and skips pending items', () => fixture(async (manager, base, directory) => {
 const created = await manager.create(`${base}/slow,${base}/file.txt`, directory, 1);
 const end = Date.now() + 3000;
 while (!manager.get(created.id).files[0].bytes && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
 assert.ok(manager.get(created.id).files[0].bytes > 0);
 manager.cancel(created.id);
 const job = await finished(manager, created.id);
 assert.equal(job.status, 'cancelled'); assert.equal(job.succeeded, 0);
 assert.deepEqual(job.files.map(file => file.status), ['cancelled', 'cancelled']);
 assert.deepEqual(await readdir(directory), []);
}));

test('timeouts and interrupted bodies clean up incomplete files and continue', () => fixture(async (manager, base, directory) => {
 const created = await manager.create(`${base}/slow,${base}/broken,${base}/file.txt`, directory);
 const job = await finished(manager, created.id);
 assert.equal(job.failed, 2); assert.equal(job.succeeded, 1);
 assert.deepEqual(await readdir(directory), ['file.txt']);
}, 100));

test('rejects empty links and invalid directories without starting a job', () => fixture(async (manager, base, directory) => {
 await assert.rejects(manager.create('ftp://example.com/file', directory), /HTTP/);
 await assert.rejects(manager.create(`${base}/file.txt`, 'relative'), /绝对路径/);
 await writeFile(path.join(directory, 'file'), 'x');
 await assert.rejects(manager.create(`${base}/file.txt`, path.join(directory, 'file')), /目录/);
 assert.throws(() => manager.get('unknown'), /不存在/);
}));

test('API creates, polls and validates tasks using the project Result envelope', () => fixture(async (manager, base, directory) => {
 const app = Fastify(); await app.register(batchDownloadRoutes, {prefix: '/batchDownload', manager});
 try {
  const response = (await app.inject({method: 'POST', url: '/batchDownload/jobs', payload: {input: JSON.stringify({url: `${base}/file.txt`}), outputDirectory: directory}})).json();
  assert.equal(response.code, 200); assert.equal(response.success, true);
  await finished(manager, response.result.id);
  const polled = (await app.inject(`/batchDownload/jobs/${response.result.id}`)).json();
  assert.equal(polled.result.succeeded, 1);
  assert.equal((await app.inject({method: 'POST', url: '/batchDownload/jobs', payload: {input: 'bad', outputDirectory: directory}})).json().code, 400);
  assert.equal((await app.inject('/batchDownload/jobs/unknown')).json().code, 404);
 } finally {await app.close();}
}));
