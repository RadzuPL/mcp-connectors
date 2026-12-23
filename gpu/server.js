'use strict';
// gpu: a small, read-only MCP server for NVIDIA GPU state.
//
// It reads the JSON snapshot of an "Nvidia Status" exporter (edddeduck/nvidia-status,
// GET /json on port 9835) and answers with short plain text, so the model can check GPU
// temperatures, VRAM, power, throttling and which container uses which card without a
// person attaching anything by hand. The Glances-based `metrics` connector only offers
// resources (no tools), so a model cannot call it on its own; this one exposes tools.
//
//   status   one compact block per GPU + the processes on it
//   raw      the exporter's JSON for one GPU (or one section of it), size-capped
//
// Only ever sends GET <NVIDIA_STATUS_URL>/json. The exporter also has unauthenticated
// POST endpoints (/api/settings, /power_limit); this server never calls them.
// No dependencies: Node core modules only; MCP over stdio (line-delimited JSON-RPC),
// wrapped by supergateway like every other gateway image in this repo.

const http = require('http');
const https = require('https');
const readline = require('readline');

const MAX_API_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 12000;
const TIMEOUT_MS = 20000; // /json runs nvidia-smi a few times per request; a second or two is normal
const SECTIONS = ['temp', 'util', 'clocks_mhz', 'power_w', 'memory_mb', 'pcie', 'throttle', 'info', 'encode', 'decode'];

class ToolError extends Error {}

// ------------------------------------------------------------- exporter API

function baseUrl() {
  const raw = process.env.NVIDIA_STATUS_URL || 'http://nvidia-status:9835';
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    throw new ToolError(`NVIDIA_STATUS_URL is not a valid URL: ${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ToolError('NVIDIA_STATUS_URL must start with http:// or https://');
  }
  return u;
}

function fetchSnapshot() {
  return new Promise((resolve, reject) => {
    let url;
    try {
      const base = baseUrl();
      url = new URL(base.pathname.replace(/\/+$/, '') + '/json', base);
    } catch (err) {
      return reject(err);
    }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method: 'GET', timeout: TIMEOUT_MS, headers: { Accept: 'application/json' } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_API_BYTES) {
          req.destroy(new ToolError('exporter response too large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 404) {
          return reject(new ToolError(`exporter answered 404 on /json (${oneLine(body, 80)}); turn ENABLE_JSON on in Nvidia Status`));
        }
        if (res.statusCode !== 200) return reject(new ToolError(`exporter answered HTTP ${res.statusCode}: ${oneLine(body, 120)}`));
        try {
          const j = JSON.parse(body);
          if (!j || !Array.isArray(j.gpus)) throw new Error('no gpus array');
          resolve(j);
        } catch (err) {
          reject(new ToolError(`exporter returned unexpected JSON (${err.message})`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new ToolError(`exporter did not answer within ${TIMEOUT_MS / 1000}s`)));
    req.on('error', reject);
    req.end();
  });
}

// --------------------------------------------------------------- formatting

function cap(text, max = MAX_OUTPUT_CHARS) {
  if (text.length <= max) return text;
  return text.slice(0, max) + `\n[output cut at ${max} chars]`;
}

function oneLine(s, max) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// number -> compact string; null/undefined -> '?'
function n(v, digits = 0) {
  if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '?';
  const x = Number(v);
  return digits ? String(Math.round(x * 10 ** digits) / 10 ** digits) : String(Math.round(x));
}

// The BAR0 reader reports 0 when it cannot read a sensor (GDDR6 VRAM on many cards).
function temp(v) {
  return v === null || v === undefined || Number(v) <= 0 ? null : v;
}

// Collapse identical users of one GPU (e.g. six ffmpeg workers of one container) into one entry.
function groupProcs(procs) {
  const groups = new Map();
  for (const p of procs) {
    const proc = p.name ? String(p.name).split('/').pop() : '';
    const key = `${p.container || ''}\u0000${proc}`;
    let g = groups.get(key);
    if (!g) {
      g = { container: p.container, name: p.name, pid: p.pid, used_mb: 0, sm: null, enc: null, dec: null, count: 0 };
      groups.set(key, g);
    }
    g.count += 1;
    g.used_mb += Number(p.used_mb) || 0;
    for (const k of ['sm', 'enc', 'dec']) {
      if (p[k] !== null && p[k] !== undefined) g[k] = (g[k] || 0) + Number(p[k]);
    }
  }
  return [...groups.values()].sort((a, b) => b.used_mb - a.used_mb);
}

// Newer nvidia-smi appends notes such as "[Deprecated; will be removed ...]" to version fields.
function ver(v) {
  return String(v).replace(/\s*\[.*$/, '').trim();
}

function stamp(ms) {
  if (!ms) return '?';
  // sv-SE gives "YYYY-MM-DD HH:MM:SS" in the container's TZ
  return new Date(ms).toLocaleString('sv-SE', { hour12: false });
}

function activeThrottles(t) {
  if (!t) return '?';
  const on = ['sw_power_cap', 'hw_thermal', 'sw_thermal', 'hw_power_brake', 'sync_boost']
    .filter((k) => Number(t[k]) === 1);
  if (on.length) return on.join(', ');
  return Number(t.idle) === 1 ? 'none (idle)' : 'none';
}

function procLabel(p) {
  const who = p.container ? `${p.container}` : p.name ? String(p.name).split('/').pop() : `pid ${p.pid}`;
  const bits = [p.count > 1 ? `${who} x${p.count}` : `${who}`, `${n(p.used_mb)} MB`];
  if (p.sm !== null && p.sm !== undefined) bits.push(`sm ${n(p.sm)}%`);
  if (Number(p.enc) > 0) bits.push(`enc ${n(p.enc)}%`);
  if (Number(p.dec) > 0) bits.push(`dec ${n(p.dec)}%`);
  const proc = p.name ? oneLine(String(p.name).split('/').pop(), 40) : '';
  if (p.container && proc && proc !== p.container) bits.push(`(${proc})`);
  return bits.join(' ');
}

function gpuBlock(g, procs, detail) {
  const t = g.temp || {};
  const u = g.util || {};
  const m = g.memory_mb || {};
  const pw = g.power_w || {};
  const c = g.clocks_mhz || {};
  const pc = g.pcie || {};
  const e = g.encode || {};
  const lines = [];
  lines.push(`GPU${g.index} ${oneLine(g.name, 60)} | ${g.pstate || '?'}`);
  lines.push(
    `  temp core ${n(t.core)}°C, junction ${n(temp(t.junction))}, vram ${n(temp(t.vram))}` +
      (t.slowdown != null ? ` (slowdown ${n(t.slowdown)}, shutdown ${n(t.shutdown)})` : '') +
      ` | fan ${n(g.fan_pct)}%`
  );
  lines.push(
    `  util gpu ${n(u.gpu)}% mem ${n(u.memory)}% enc ${n(u.encoder)}% dec ${n(u.decoder)}%` +
      ` | VRAM ${n(m.used)}/${n(m.total)} MB` +
      ` | power ${n(pw.draw, 1)}/${n(pw.limit)} W`
  );
  lines.push(`  throttle: ${activeThrottles(g.throttle)}`);
  if (Number(e.sessions) > 0 || Number(e.fbc_sessions) > 0) {
    const sess = (e.sessions_detail || [])
      .slice(0, 5)
      .map((s) => `${s.codec || '?'} ${s.width || '?'}x${s.height || '?'}@${n(s.fps)}${s.container ? ' ' + s.container : ''}`)
      .join('; ');
    lines.push(`  nvenc ${n(e.sessions)} sessions, ${n(e.avg_fps)} fps avg${sess ? ': ' + sess : ''}${Number(e.fbc_sessions) > 0 ? ` | fbc ${n(e.fbc_sessions)}` : ''}`);
  }
  if (detail) {
    lines.push(
      `  clocks gr ${n(c.graphics)}/${n(c.graphics_max)} MHz, mem ${n(c.memory)}/${n(c.memory_max)}, sm ${n(c.sm)}, video ${n(c.video)}`
    );
    lines.push(
      `  power limits: enforced ${n(pw.enforced_limit)} W, default ${n(pw.default_limit)}, range ${n(pw.min_limit)}-${n(pw.max_limit)}`
    );
    lines.push(
      `  pcie gen ${n(pc.gen_current)}/${n(pc.gen_max)} x${n(pc.width_current)}/${n(pc.width_max)}, rx ${n(pc.rx_mbps, 1)} tx ${n(pc.tx_mbps, 1)} MB/s`
    );
    const ctr = (g.throttle && g.throttle.counters_us) || {};
    const ctrs = Object.entries(ctr)
      .filter(([, v]) => Number(v) > 0)
      .map(([k, v]) => `${k} ${n(Number(v) / 1e6, 1)}s`);
    if (ctrs.length) lines.push(`  throttle time since driver load: ${ctrs.join(', ')}`);
    const info = g.info || {};
    const idBits = [info.vendor, info.architecture, info.vbios && `vbios ${info.vbios}`, info.driver_version && `driver ${ver(info.driver_version)}`, info.cuda_version && `cuda ${ver(info.cuda_version)}`].filter(Boolean);
    if (idBits.length) lines.push(`  ${idBits.join(', ')}`);
  }
  if (procs.length) {
    const grouped = groupProcs(procs);
    const shown = grouped.slice(0, 12).map(procLabel);
    lines.push(`  processes: ${shown.join('; ')}${grouped.length > 12 ? `; +${grouped.length - 12} more` : ''}`);
  } else {
    lines.push('  processes: none');
  }
  return lines.join('\n');
}

function pickGpus(snap, gpuArg) {
  if (gpuArg === undefined || gpuArg === null || gpuArg === '') return snap.gpus;
  const idx = Number.parseInt(gpuArg, 10);
  if (Number.isNaN(idx)) throw new ToolError('gpu must be a GPU index (0, 1, ...)');
  const found = snap.gpus.filter((g) => Number(g.index) === idx);
  if (!found.length) throw new ToolError(`no GPU ${idx}; available: ${snap.gpus.map((g) => g.index).join(', ') || 'none'}`);
  return found;
}

// ------------------------------------------------------------------ tools

async function toolStatus(args) {
  const snap = await fetchSnapshot();
  const gpus = pickGpus(snap, args.gpu);
  const procs = Array.isArray(snap.processes) ? snap.processes : [];
  const head = `${snap.gpus.length} GPU${snap.gpus.length === 1 ? '' : 's'} @ ${stamp(snap.timestamp)}`;
  if (!snap.gpus.length) return `${head}\n(no GPUs reported: check that the exporter runs with --runtime=nvidia)`;
  const blocks = gpus.map((g) => gpuBlock(g, procs.filter((p) => Number(p.gpu) === Number(g.index)), args.detail === true));
  return cap(`${head}\n${blocks.join('\n')}`);
}

async function toolRaw(args) {
  const snap = await fetchSnapshot();
  if (args.gpu === undefined || args.gpu === null || args.gpu === '') {
    throw new ToolError('raw needs gpu (index); use status for an overview of all GPUs');
  }
  const g = pickGpus(snap, args.gpu)[0];
  let out;
  if (args.section) {
    if (args.section === 'processes') {
      out = (snap.processes || []).filter((p) => Number(p.gpu) === Number(g.index));
    } else if (SECTIONS.includes(args.section)) {
      out = g[args.section];
    } else {
      throw new ToolError(`section must be one of: ${SECTIONS.join(', ')}, processes`);
    }
  } else {
    out = { ...g, processes: (snap.processes || []).filter((p) => Number(p.gpu) === Number(g.index)) };
  }
  return cap(JSON.stringify(out));
}

const TOOLS = [
  {
    name: 'status',
    description:
      'NVIDIA GPU state, compact text: temps (core/junction/vram), utilisation, VRAM, power, fan, active throttle reasons, NVENC and which containers use each GPU.',
    inputSchema: {
      type: 'object',
      properties: {
        gpu: { type: 'integer', description: 'only this GPU index (default: all)' },
        detail: { type: 'boolean', description: 'add clocks, power limits, PCIe link, throttle counters, driver/vbios (default false)' },
      },
    },
    run: toolStatus,
  },
  {
    name: 'raw',
    description: "Exporter JSON for one GPU, or one section of it. Use only when status lacks a field.",
    inputSchema: {
      type: 'object',
      properties: {
        gpu: { type: 'integer', description: 'GPU index' },
        section: { type: 'string', enum: [...SECTIONS, 'processes'], description: 'only this part (default: whole GPU object)' },
      },
      required: ['gpu'],
    },
    run: toolRaw,
  },
];

// -------------------------------------------------------------------- MCP

function describeError(err) {
  if (err instanceof ToolError) return err.message;
  const code = err && (err.code || err.message);
  return `cannot reach Nvidia Status at NVIDIA_STATUS_URL (${code})`;
}

async function handleRequest(msg) {
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'gpu', version: '1.0.0' },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const p = msg.params || {};
      const tool = TOOLS.find((t) => t.name === p.name);
      if (!tool) {
        const e = new Error(`unknown tool: ${p.name}`);
        e.rpcCode = -32602;
        throw e;
      }
      try {
        const text = await tool.run(p.arguments || {});
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        return { content: [{ type: 'text', text: describeError(err) }], isError: true };
      }
    }
    default: {
      const e = new Error(`method not found: ${msg.method}`);
      e.rpcCode = -32601;
      throw e;
    }
  }
}

function main() {
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const pending = new Set();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (!msg || msg.id === undefined || msg.id === null) return; // notification
    const job = handleRequest(msg)
      .then((result) => send({ jsonrpc: '2.0', id: msg.id, result }))
      .catch((err) => send({ jsonrpc: '2.0', id: msg.id, error: { code: err.rpcCode || -32603, message: err.message } }))
      .finally(() => pending.delete(job));
    pending.add(job);
  });
  rl.on('close', () => {
    Promise.all([...pending]).then(() => process.exit(0));
  });
}

module.exports = { handleRequest, gpuBlock, activeThrottles, TOOLS, ToolError };

if (require.main === module) main();
