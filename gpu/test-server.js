'use strict';
// Tests for the gpu connector against a fake Nvidia Status exporter. Run: node gpu/test-server.js
const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

function gpu(index, over = {}) {
  return {
    index,
    uuid: `GPU-${index}`,
    name: 'NVIDIA GeForce RTX 3060',
    pstate: 'P2',
    temp: { core: 54, junction: 66.4, vram: 62, target: 83, slowdown: 98, shutdown: 101, max_op: 93 },
    util: { gpu: 35, memory: 12, encoder: 0, decoder: 0 },
    clocks_mhz: { graphics: 1777, sm: 1777, memory: 7300, video: 1560, graphics_max: 2100, memory_max: 7501 },
    power_w: { draw: 92.31, limit: 170, enforced_limit: 170, default_limit: 170, min_limit: 100, max_limit: 170 },
    memory_mb: { total: 12884, used: 8123, free: 4761 },
    fan_pct: 41,
    pcie: { gen_current: 3, gen_max: 4, width_current: 16, width_max: 16, rx_mbps: 12.34, tx_mbps: 3.2 },
    throttle: { sw_power_cap: 0, hw_thermal: 0, sw_thermal: 0, hw_power_brake: 0, sync_boost: 0, idle: 0,
      counters_us: { sw_power_cap: 12500000, hw_thermal: 0 } },
    info: { serial: 'SERIAL-SECRET-123', vbios: '94.06.2F.00.9A', vendor: 'MSI', architecture: 'Ampere', driver_version: '580.95 [Deprecated; will be removed in CUDA 14.0. Use KMD Version instead]', cuda_version: '13.0 [Deprecated; x]' },
    encode: { sessions: 0, avg_fps: 0, avg_latency_us: 0, util: 0, jpeg_util: 0, ofa_util: 0, fbc_sessions: 0, fbc_fps: 0, fbc_latency_us: 0, sessions_detail: [] },
    decode: { util: 0 },
    ...over,
  };
}

const SNAP = {
  timestamp: Date.parse('2026-12-15T21:19:23Z'),
  gpus: [
    gpu(0),
    gpu(1, {
      temp: { core: 36, junction: 46, vram: 0, target: 83, slowdown: 95, shutdown: 98, max_op: 93 },
      throttle: { sw_power_cap: 1, hw_thermal: 0, sw_thermal: 1, hw_power_brake: 0, sync_boost: 0, idle: 0, counters_us: {} },
      encode: { sessions: 1, avg_fps: 30, sessions_detail: [{ pid: 9, codec: 'H264', width: 1920, height: 1080, fps: 30, latency_us: 900, container: 'plex' }], fbc_sessions: 0 },
    }),
  ],
  processes: [
    { gpu: 0, pid: 101, name: '/usr/bin/ollama', used_mb: 7980, sm: 33, enc: 0, dec: 0, container: 'ollama', container_id: 'abc' },
    { gpu: 0, pid: 111, name: 'ffmpeg', used_mb: 126, sm: 0, enc: 0, dec: 1, container: 'frigate', container_id: 'f' },
    { gpu: 0, pid: 112, name: 'ffmpeg', used_mb: 130, sm: null, enc: null, dec: null, container: 'frigate', container_id: 'f' },
    { gpu: 0, pid: 113, name: 'ffmpeg', used_mb: 129, sm: 2, enc: 0, dec: 3, container: 'frigate', container_id: 'f' },
    { gpu: 1, pid: 202, name: 'python3', used_mb: 2100, sm: null, enc: null, dec: null, container: null, container_id: null },
  ],
};

let mode = 'ok';
const requests = [];
const fake = http.createServer((req, res) => {
  requests.push(req.method + ' ' + req.url);
  if (mode === 'disabled') {
    res.writeHead(404);
    return res.end('json endpoint disabled\n');
  }
  if (mode === 'garbage') {
    res.writeHead(200);
    return res.end('<html>');
  }
  if (req.url === '/json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(SNAP));
  }
  res.writeHead(404);
  res.end('not found\n');
});

function rpc(child, id, method, params) {
  return new Promise((resolve) => {
    const onData = (buf) => {
      for (const line of buf.toString().split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        if (msg.id === id) {
          child.stdout.off('data', onData);
          resolve(msg);
        }
      }
    };
    child.stdout.on('data', onData);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

fake.listen(0, '127.0.0.1', async () => {
  const port = fake.address().port;
  const child = spawn('node', [path.join(__dirname, 'server.js')], {
    env: { ...process.env, NVIDIA_STATUS_URL: `http://127.0.0.1:${port}/`, TZ: 'Europe/Warsaw' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const call = async (id, name, args) => {
    const r = await rpc(child, id, 'tools/call', { name, arguments: args });
    return { text: r.result.content[0].text, isError: !!r.result.isError };
  };
  try {
    const init = await rpc(child, 1, 'initialize', { protocolVersion: '2025-06-18' });
    assert.strictEqual(init.result.protocolVersion, '2025-06-18');
    const list = await rpc(child, 2, 'tools/list', {});
    assert.deepStrictEqual(list.result.tools.map((t) => t.name), ['status', 'raw']);
    assert.ok(JSON.stringify(list.result.tools).length < 1500, 'tool schemas must stay small');

    // status: all GPUs, compact
    let r = await call(3, 'status', {});
    assert.ok(r.text.startsWith('2 GPUs @ 2026-12-15 22:19:23'), r.text.split('\n')[0]);
    assert.ok(r.text.includes('GPU0 NVIDIA GeForce RTX 3060 | P2'), r.text);
    assert.ok(r.text.includes('temp core 54°C, junction 66, vram 62 (slowdown 98, shutdown 101)'), r.text);
    assert.ok(r.text.includes('VRAM 8123/12884 MB | power 92.3/170 W'), r.text);
    assert.ok(r.text.includes('processes: ollama 7980 MB sm 33%'), r.text);
    assert.ok(!r.text.includes('(ollama)'), 'same name not repeated');
    assert.ok(r.text.includes('processes: python3 2100 MB'), r.text);
    assert.ok(r.text.includes('throttle: sw_power_cap, sw_thermal'), r.text);
    assert.ok(r.text.includes('nvenc 1 sessions, 30 fps avg: H264 1920x1080@30 plex'), r.text);
    assert.ok(!r.text.includes('clocks gr'), 'no detail by default');
    assert.ok(r.text.includes('frigate x3 385 MB sm 2% dec 4% (ffmpeg)'), 'identical workers grouped: ' + r.text);
    assert.ok(r.text.includes('junction 46, vram ?'), 'vram 0 shown as unknown: ' + r.text);
    assert.ok(!r.text.includes('SERIAL-SECRET'), 'serial never in status');
    assert.ok(r.text.length < 1200, `status stays small (${r.text.length})`);

    // status: one GPU with detail
    r = await call(4, 'status', { gpu: 0, detail: true });
    assert.ok(!r.text.includes('GPU1'));
    assert.ok(r.text.includes('clocks gr 1777/2100 MHz, mem 7300/7501'), r.text);
    assert.ok(r.text.includes('pcie gen 3/4 x16/16, rx 12.3 tx 3.2 MB/s'), r.text);
    assert.ok(r.text.includes('throttle time since driver load: sw_power_cap 12.5s'), r.text);
    assert.ok(r.text.includes('MSI, Ampere, vbios 94.06.2F.00.9A, driver 580.95, cuda 13.0'), r.text);

    r = await call(5, 'status', { gpu: 7 });
    assert.ok(r.isError && /no GPU 7; available: 0, 1/.test(r.text), r.text);

    // raw
    r = await call(6, 'raw', { gpu: 1, section: 'power_w' });
    assert.deepStrictEqual(JSON.parse(r.text), SNAP.gpus[1].power_w);
    r = await call(7, 'raw', { gpu: 0, section: 'processes' });
    assert.strictEqual(JSON.parse(r.text).length, 4);
    r = await call(8, 'raw', { gpu: 0 });
    assert.strictEqual(JSON.parse(r.text).processes[0].container, 'ollama');
    r = await call(9, 'raw', { gpu: 0, section: 'nope' });
    assert.ok(r.isError && /section must be one of/.test(r.text));
    r = await call(10, 'raw', {});
    assert.ok(r.isError && /needs gpu/.test(r.text));

    // exporter-side problems become short messages
    if (process.env.SHOW) console.log((await call(98, 'status', {})).text);
    mode = 'disabled';
    r = await call(11, 'status', {});
    assert.ok(r.isError && /ENABLE_JSON/.test(r.text), r.text);
    mode = 'garbage';
    r = await call(12, 'status', {});
    assert.ok(r.isError && /unexpected JSON/.test(r.text), r.text);

    // only GET /json ever hits the exporter
    assert.ok(requests.every((q) => q === 'GET /json'), requests.join(', '));
    console.log('gpu: all tests passed');
  } catch (err) {
    console.error('gpu: TEST FAILED\n' + (err.stack || err));
    process.exitCode = 1;
  } finally {
    child.stdin.end();
    fake.close();
  }
});
