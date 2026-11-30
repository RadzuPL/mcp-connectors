'use strict';
// Tests for gemini/server.js against an in-memory mock of the Gemini Interactions API.
// Run: node gemini/test-server.js

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const srv = require('./server.js');

const KEY = 'secret-gemini-key';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3, 4, 5, 6, 7, 8]);
const calls = [];
let mode = 'ok';

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push({ method: req.method, url: req.url, key: req.headers['x-goog-api-key'], body });
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (mode === 'hang') return;
    if (mode === '402') return send(402, { error: { message: `no credits for key ${KEY}` } });
    if (mode === 'blocked') return send(200, { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'I cannot draw that.' }] }] });
    send(200, {
      status: 'completed',
      steps: [
        { type: 'thought', content: [{ type: 'image', data: Buffer.from('draft').toString('base64') }] },
        { type: 'model_output', content: [{ type: 'image', mime_type: 'image/jpeg', data: JPEG.toString('base64') }] },
      ],
    });
  });
});

let tmp;
let images;
function reset(limit = '1') {
  calls.length = 0;
  mode = 'ok';
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-'));
  images = path.join(tmp, 'images');
  Object.assign(process.env, {
    GEMINI_IMAGE_DIR: images,
    GEMINI_STATE_DIR: path.join(tmp, 'state'),
    GEMINI_API_KEY: KEY,
    GEMINI_DAILY_LIMIT_USD: limit,
    GEMINI_API_BASE: `http://127.0.0.1:${mock.address().port}`,
    GEMINI_TIMEOUT_MS: '2000',
  });
  delete process.env.GEMINI_ENABLE_PRO;
  delete process.env.GEMINI_API_KEY_FILE;
  delete process.env.GEMINI_HOST_PATH;
}
async function call(name, args = {}) {
  const r = await srv.handleRequest({ method: 'tools/call', params: { name, arguments: args } });
  const text = r.content[0].text;
  assert(!text.includes(KEY), 'the key must never appear in output');
  return { text, err: Boolean(r.isError) };
}
const budget = () => JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'budget.json'), 'utf8'));
const list = () => (fs.existsSync(images) ? fs.readdirSync(images) : []);

const tests = {
  async 'tool list'() {
    reset();
    const r = await srv.handleRequest({ method: 'tools/list' });
    assert.deepStrictEqual(r.tools.map((t) => t.name), ['generate_image', 'list_images', 'status']);
  },
  async 'generates, saves, counts, sends the documented request'() {
    reset();
    const r = await call('generate_image', { prompt: 'Łódź we mgle', aspect_ratio: '16:9' });
    assert(!r.err, r.text);
    assert.strictEqual(list().length, 1);
    assert(/^\d{8}-\d{6}-lodz-we-mgle-[0-9a-f]{4}\.jpg$/.test(list()[0]), list()[0]);
    assert(fs.readFileSync(path.join(images, list()[0])).equals(JPEG));
    assert(!r.text.includes(JPEG.toString('base64')));
    assert.strictEqual(budget().spent, 33600);
    const c = calls[0];
    assert.strictEqual(c.url, '/v1beta/interactions');
    assert.strictEqual(c.key, KEY);
    assert.strictEqual(c.body.model, 'gemini-nano-banana-2.1');
    assert.strictEqual(c.body.store, false);
    assert.deepStrictEqual(c.body.response_format, { type: 'image', mime_type: 'image/jpeg', aspect_ratio: '16:9', image_size: '1K' });
    assert((await call('list_images')).text.includes(list()[0]));
  },
  async 'editing sends the reference image'() {
    reset();
    fs.mkdirSync(images, { recursive: true });
    fs.writeFileSync(path.join(images, 'ref.jpg'), JPEG);
    const r = await call('generate_image', { prompt: 'add rain', input_images: ['ref.jpg'] });
    assert(!r.err, r.text);
    assert.deepStrictEqual(calls[0].body.input[1], { type: 'image', mime_type: 'image/jpeg', data: JPEG.toString('base64') });
  },
  async 'reference images stay inside the folder'() {
    reset();
    fs.mkdirSync(images, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'outside.jpg'), JPEG);
    fs.symlinkSync(path.join(tmp, 'outside.jpg'), path.join(images, 'link.jpg'));
    fs.writeFileSync(path.join(images, 'text.jpg'), 'not an image');
    for (const n of ['../outside.jpg', path.join(tmp, 'outside.jpg'), 'link.jpg', 'text.jpg', 'missing.jpg', '.']) {
      assert((await call('generate_image', { prompt: 'x', input_images: [n] })).err, n);
    }
    assert.strictEqual(calls.length, 0);
  },
  async 'the daily limit stops calls before they leave'() {
    reset('0.07');
    assert(!(await call('generate_image', { prompt: 'a' })).err);
    assert(!(await call('generate_image', { prompt: 'b' })).err);
    const r = await call('generate_image', { prompt: 'c' });
    assert(r.err && /daily limit/.test(r.text), r.text);
    assert.strictEqual(calls.length, 2);
  },
  async 'parallel requests cannot pass the limit'() {
    reset('0.10');
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => call('generate_image', { prompt: `p${i}` })));
    assert.strictEqual(rs.filter((r) => !r.err).length, 2);
    assert.strictEqual(calls.length, 2);
  },
  async 'separate processes share the limit'() {
    reset('0.10');
    const one = () => new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: process.env });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('close', () => resolve(JSON.parse(out)));
      p.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'x' } } })}\n`);
    });
    const rs = await Promise.all(Array.from({ length: 6 }, one));
    assert.strictEqual(rs.filter((r) => !r.result.isError).length, 2);
    assert.strictEqual(budget().spent, 67200);
  },
  async 'limit 0 blocks, a broken limit or budget file fails closed'() {
    reset('0');
    assert((await call('generate_image', { prompt: 'a' })).err);
    reset('abc');
    assert((await call('generate_image', { prompt: 'a' })).err);
    reset();
    fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'state', 'budget.json'), '{');
    assert(/damaged/.test((await call('generate_image', { prompt: 'a' })).text));
    assert.strictEqual(calls.length, 0);
  },
  async 'a new day starts from zero'() {
    reset('0.05');
    fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'state', 'budget.json'), JSON.stringify({ day: '2000-01-01', spent: 999999, images: 9 }));
    assert(!(await call('generate_image', { prompt: 'a' })).err);
    assert.strictEqual(budget().images, 1);
  },
  async 'an API error is refunded and hides the key'() {
    reset();
    mode = '402';
    const r = await call('generate_image', { prompt: 'a' });
    assert(r.err && /402/.test(r.text) && /prepay/.test(r.text), r.text);
    assert.strictEqual(budget().spent, 0);
  },
  async 'a refused connection is refunded'() {
    reset();
    process.env.GEMINI_API_BASE = 'http://127.0.0.1:1';
    const r = await call('generate_image', { prompt: 'a' });
    assert(r.err && /cannot reach/.test(r.text), r.text);
    assert.strictEqual(budget().spent, 0);
  },
  async 'a timeout and an empty answer stay counted'() {
    reset();
    mode = 'hang';
    process.env.GEMINI_TIMEOUT_MS = '200';
    assert(/stays counted/.test((await call('generate_image', { prompt: 'a' })).text));
    mode = 'blocked';
    assert(/cannot draw/.test((await call('generate_image', { prompt: 'b' })).text));
    assert.strictEqual(budget().spent, 67200);
    assert.strictEqual(list().length, 0);
  },
  async 'pro is off by default and bad arguments cost nothing'() {
    reset();
    for (const a of [{ model: 'pro' }, { model: 'constructor' }, { size: '8K' }, { aspect_ratio: '7:1' }, { prompt: '  ' }]) {
      assert((await call('generate_image', { prompt: 'a', ...a })).err, JSON.stringify(a));
    }
    assert.strictEqual(calls.length, 0);
    process.env.GEMINI_ENABLE_PRO = 'true';
    assert(!(await call('generate_image', { prompt: 'a', model: 'pro' })).err);
    assert.strictEqual(budget().spent, 134000);
  },
  async 'key file, and no key at all'() {
    reset();
    delete process.env.GEMINI_API_KEY;
    assert((await call('generate_image', { prompt: 'a' })).err);
    process.env.GEMINI_API_KEY_FILE = path.join(tmp, 'key');
    fs.writeFileSync(process.env.GEMINI_API_KEY_FILE, `${KEY}\n`);
    assert(/api key: ok/.test((await call('status')).text));
  },
  async 'plain http to a foreign host is refused'() {
    reset();
    process.env.GEMINI_API_BASE = 'http://example.com';
    assert(/https/.test((await call('generate_image', { prompt: 'a' })).text));
  },
};

mock.listen(0, '127.0.0.1', async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${name}: ${err.stack}`);
    }
  }
  console.log(`${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`);
  mock.closeAllConnections();
  mock.close();
  process.exit(failed ? 1 : 0);
});
