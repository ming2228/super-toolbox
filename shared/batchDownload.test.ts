import assert from 'node:assert/strict';
import {test} from 'node:test';
import {extractDownloadUrls} from './batchDownload.ts';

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
