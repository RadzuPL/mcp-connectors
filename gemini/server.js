'use strict';
// gemini: a deliberately small MCP server for image generation and editing with the Gemini API
// (Nano Banana models, Interactions endpoint).
//
// Design, in the spirit of the other own servers in this repo:
//   * images are written to a folder; the answer is a short text with the file name. No base64
//     goes back to the model,
//   * a daily spending limit lives in this process and is stored on disk, because supergateway
//     starts a new process for every request in stateless mode. The cost is reserved BEFORE the
//     call, so parallel requests cannot slip past the limit,
//   * the amounts are estimates (list price of one output image). Input and thinking tokens are
//     billed on top, so keep a spend cap in AI Studio as well,
//   * requests are sent with store=false, so Google does not keep the interaction,
//   * the API key only ever goes to the API host and never appears in any output,
//   * reference images for editing can only be read from the image folder.
//
// No dependencies: Node core modules only; MCP over stdio (line-delimited JSON-RPC).

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const DEFAULT_API_BASE = 'https://generativelanguage.googleapis.com';
const MAX_API_BYTES = 64 * 1024 * 1024;
const MAX_INPUT_BYTES = 7 * 1024 * 1024;
const MAX_INPUT_IMAGES = 4;
const MAX_PROMPT_CHARS = 8000;
const LOCK_STALE_MS = 30000;

// USD per output image, from https://ai.google.dev/pricing (checked 2026-11).
const MODELS = {
  'nano-banana': { id: 'gemini-nano-banana-2.1', price: { '1K': 0.0336, '2K': 0.0504, '4K': 0.113 } },
  pro: { id: 'gemini-3-pro-image', price: { '1K': 0.134, '2K': 0.134, '4K': 0.24 } },
};
const RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];

class ToolError extends Error {}

// ------------------------------------------------------------------ config

const flag = (name) => /^(true|1|yes)$/i.test(process.env[name] || '');
const imageDir = () => process.env.GEMINI_IMAGE_DIR || '/data/images';
const stateDir = () => process.env.GEMINI_STATE_DIR || '/data/state';
const timeoutMs = () => positiveInt(process.env.GEMINI_TIMEOUT_MS, 90000);

function positiveInt(v, fallback) {
  const n = parseInt(v || '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// A limit that cannot be read must never turn into "no limit".
function dailyLimit() {
  const raw = (process.env.GEMINI_DAILY_LIMIT_USD || '').trim();
  if (!raw) return 0.5;
  const n = Number(raw.replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) throw new ToolError('GEMINI_DAILY_LIMIT_USD is not a number >= 0');
  return n;
}

function apiKey() {
  const file = process.env.GEMINI_API_KEY_FILE;
  let k = '';
  if (file) {
    try {
      k = fs.readFileSync(file, 'utf8').trim();
    } catch (err) {
      throw new ToolError(`cannot read GEMINI_API_KEY_FILE (${(err && err.code) || 'error'})`);
    }
  } else {
    k = (process.env.GEMINI_API_KEY || '').trim();
  }
  if (!k) throw new ToolError('no API key: set GEMINI_API_KEY_FILE (or GEMINI_API_KEY)');
  if (/\s/.test(k)) throw new ToolError('the API key file must hold the key only (one line, no spaces)');
  return k;
}

function apiBase() {
  let u;
  try {
    u = new URL(process.env.GEMINI_API_BASE || DEFAULT_API_BASE);
  } catch (_) {
    throw new ToolError('GEMINI_API_BASE is not a valid URL');
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new ToolError('GEMINI_API_BASE must use https');
  }
  return u;
}

// ------------------------------------------------------------------ files

// Unraid shares are used as nobody:users (99:100); containers run as root.
function share(p, mode) {
  try {
    fs.chmodSync(p, mode);
    fs.chownSync(p, positiveInt(process.env.PUID, 99), positiveInt(process.env.PGID, 100));
  } catch (_) {
    // not fatal: the file exists, only its owner differs
  }
}

function ensureDir(dir) {
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { recursive: true });
  share(dir, 0o775);
}

function sniff(buf) {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

// A reference image: a path relative to the image folder, links resolved.
function readInput(name) {
  if (typeof name !== 'string' || !name.trim()) throw new ToolError('input_images must be a list of file names');
  let root;
  let real;
  try {
    root = fs.realpathSync(imageDir());
    real = fs.realpathSync(path.resolve(root, name));
  } catch (_) {
    throw new ToolError(`input image not found in the image folder: ${name}`);
  }
  if (!real.startsWith(root + path.sep)) throw new ToolError(`input image must be inside the image folder: ${name}`);
  const st = fs.statSync(real);
  if (!st.isFile()) throw new ToolError(`not a file: ${name}`);
  if (st.size > MAX_INPUT_BYTES) throw new ToolError(`input image larger than 7 MB: ${name}`);
  const data = fs.readFileSync(real);
  const kind = sniff(data);
  if (!kind) throw new ToolError(`not a PNG, JPEG or WebP image: ${name}`);
  return { type: 'image', mime_type: kind.mime, data: data.toString('base64') };
}

function slug(s) {
  return String(s)
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'L')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '') || 'image';
}

const pad = (n) => String(n).padStart(2, '0');
// Local time of the container (TZ).
function today(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function stamp(d = new Date()) {
  return `${today(d).replace(/-/g, '')}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function saveImage(buf, kind, label) {
  ensureDir(imageDir());
  const name = `${stamp()}-${slug(label)}-${crypto.randomBytes(2).toString('hex')}.${kind.ext}`;
  const full = path.join(imageDir(), name);
  fs.writeFileSync(full, buf, { flag: 'wx' });
  share(full, 0o664);
  return name;
}

// ------------------------------------------------------------------ budget

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const micro = (usd) => Math.round(usd * 1e6);
const usd = (m) => `$${(m / 1e6).toFixed(4)}`;

async function withLock(fn) {
  ensureDir(stateDir());
  const lock = path.join(stateDir(), 'budget.lock');
  for (let i = 0; i < 200; i++) {
    try {
      fs.mkdirSync(lock);
    } catch (err) {
      if (err.code !== 'EEXIST') throw new ToolError(`cannot write the state folder (${err.code})`);
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmdirSync(lock);
      } catch (_) {
        // another process removed it first
      }
      await sleep(25);
      continue;
    }
    try {
      return fn();
    } finally {
      fs.rmdirSync(lock);
    }
  }
  throw new ToolError('the budget file is locked, try again');
}

const budgetFile = () => path.join(stateDir(), 'budget.json');

function readBudget() {
  const day = today();
  let raw;
  try {
    raw = fs.readFileSync(budgetFile(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { day, spent: 0, images: 0 };
    throw new ToolError(`cannot read the budget file (${err.code})`);
  }
  let b;
  try {
    b = JSON.parse(raw);
  } catch (_) {
    b = null;
  }
  // Fail closed: a damaged file would otherwise reset the limit.
  if (!b || typeof b.day !== 'string' || !Number.isInteger(b.spent) || !Number.isInteger(b.images)) {
    throw new ToolError('the budget file is damaged; delete state/budget.json to start the day again');
  }
  return b.day === day ? b : { day, spent: 0, images: 0 };
}

function writeBudget(b) {
  const tmp = `${budgetFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(b));
  fs.renameSync(tmp, budgetFile());
}

function reserve(cost) {
  return withLock(() => {
    const limit = micro(dailyLimit());
    const b = readBudget();
    if (b.spent + cost > limit) {
      throw new ToolError(`daily limit reached: spent ${usd(b.spent)} of ${usd(limit)}, this image needs ${usd(cost)}. The counter resets at midnight (container time).`);
    }
    b.spent += cost;
    b.images += 1;
    writeBudget(b);
    return b.day;
  });
}

function refund(cost, day) {
  return withLock(() => {
    const b = readBudget();
    if (b.day !== day) return;
    b.spent = Math.max(0, b.spent - cost);
    b.images = Math.max(0, b.images - 1);
    writeBudget(b);
  });
}

function budgetLine() {
  const limit = micro(dailyLimit());
  const b = readBudget();
  return `today (estimate): ${usd(b.spent)} of ${usd(limit)}, images: ${b.images}, left: ${usd(Math.max(0, limit - b.spent))}`;
}

// --------------------------------------------------------------- Gemini API

const oneLine = (s, max) => String(s).replace(/\s+/g, ' ').trim().slice(0, max);

// err.billed=false means the request certainly produced nothing that is charged.
function apiError(message, billed) {
  const e = new ToolError(message);
  e.billed = billed;
  return e;
}

function callApi(body, key, base) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const lib = base.protocol === 'https:' ? https : http;
    let connected = false;
    const clean = (s) => String(s).split(key).join('[key]');
    const req = lib.request(
      {
        hostname: base.hostname,
        port: base.port || (base.protocol === 'https:' ? 443 : 80),
        path: `${base.pathname.replace(/\/+$/, '')}/v1beta/interactions`,
        method: 'POST',
        agent: false, // a fresh socket, so the connect event below is reliable
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json', 'Content-Length': payload.length },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_API_BYTES) return req.destroy(new Error('response too large'));
          chunks.push(c);
        });
        res.on('error', (e) => done(reject, apiError(`connection lost: ${clean(e.message)}`, true)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {
            json = null;
          }
          if (status >= 200 && status < 300) {
            if (!json) return done(reject, apiError('the API answered with broken JSON', true));
            return done(resolve, json);
          }
          const msg = json && json.error && json.error.message ? `: ${oneLine(clean(json.error.message), 300)}` : '';
          const hint =
            status === 401 || status === 403 ? ' (check the API key and its project)'
            : status === 402 ? ' (no prepay balance on the billing account)'
            : status === 429 ? ' (rate limit or spend cap)'
            : '';
          done(reject, apiError(`Gemini API ${status}${hint}${msg}`, false));
        });
      }
    );
    // One deadline for the whole call, not only for an idle socket.
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs());
    function done(fn, value) {
      clearTimeout(timer);
      fn(value);
    }
    req.on('socket', (s) => s.once('connect', () => { connected = true; }));
    req.on('error', (e) =>
      done(reject, apiError(
        connected
          ? `no answer from the Gemini API (${clean(e.message)}); the image may still be billed, so it stays counted`
          : `cannot reach the Gemini API (${e.code || clean(e.message)})`,
        connected
      ))
    );
    req.end(payload);
  });
}

// Image and text from the model_output steps; images inside thinking steps are drafts.
function parseResult(json) {
  let image = null;
  const texts = [];
  for (const step of Array.isArray(json.steps) ? json.steps : []) {
    if (!step || step.type !== 'model_output') continue;
    for (const part of Array.isArray(step.content) ? step.content : []) {
      if (part && part.type === 'image' && typeof part.data === 'string') image = part.data;
      else if (part && part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    }
  }
  return { image, text: oneLine(texts.join(' '), 600), status: typeof json.status === 'string' ? json.status : '' };
}

// ------------------------------------------------------------------- tools

async function toolGenerate(a) {
  const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
  if (!prompt) throw new ToolError('prompt is required');
  if (prompt.length > MAX_PROMPT_CHARS) throw new ToolError(`prompt longer than ${MAX_PROMPT_CHARS} characters`);
  const modelName = a.model || 'nano-banana';
  if (!Object.prototype.hasOwnProperty.call(MODELS, modelName)) throw new ToolError(`unknown model; use one of: ${Object.keys(MODELS).join(', ')}`);
  if (modelName === 'pro' && !flag('GEMINI_ENABLE_PRO')) throw new ToolError('the pro model is disabled on this connector (GEMINI_ENABLE_PRO is not true)');
  const model = MODELS[modelName];
  const size = a.size || '1K';
  if (!Object.prototype.hasOwnProperty.call(model.price, size)) throw new ToolError('size must be 1K, 2K or 4K');
  const ratio = a.aspect_ratio || '1:1';
  if (!RATIOS.includes(ratio)) throw new ToolError(`aspect_ratio must be one of: ${RATIOS.join(', ')}`);
  const inputs = a.input_images === undefined ? [] : a.input_images;
  if (!Array.isArray(inputs) || inputs.length > MAX_INPUT_IMAGES) throw new ToolError(`input_images must be a list of at most ${MAX_INPUT_IMAGES} file names`);

  // Everything that can fail locally fails before money is reserved.
  const parts = inputs.map(readInput);
  const key = apiKey();
  const base = apiBase();
  try {
    ensureDir(imageDir());
    fs.accessSync(imageDir(), fs.constants.W_OK);
  } catch (err) {
    throw new ToolError(`cannot write the image folder (${err.code || 'error'})`);
  }

  const cost = micro(model.price[size]);
  const day = await reserve(cost);
  let result;
  try {
    result = parseResult(
      await callApi(
        {
          model: model.id,
          input: [{ type: 'text', text: prompt }, ...parts],
          response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: ratio, image_size: size },
          store: false,
        },
        key,
        base
      )
    );
  } catch (err) {
    if (err.billed === false) await refund(cost, day);
    throw err;
  }
  if (!result.image) {
    throw new ToolError(`no image returned${result.status ? ` (status ${result.status})` : ''}${result.text ? `: ${result.text}` : ''}. It stays counted. ${budgetLine()}`);
  }
  const buf = Buffer.from(result.image, 'base64');
  const kind = sniff(buf);
  if (!kind) throw new ToolError('the API returned data that is not an image; it stays counted');
  const file = saveImage(buf, kind, a.name || prompt);
  return [
    `saved: ${file}`,
    `folder: ${process.env.GEMINI_HOST_PATH || imageDir()}`,
    `${modelName} ${size} ${ratio}, ${Math.round(buf.length / 1024)} KB, about ${usd(cost)}`,
    result.text ? `model note: ${result.text}` : '',
    budgetLine(),
  ].filter(Boolean).join('\n');
}

async function toolListImages(a) {
  const limit = Math.min(positiveInt(String(a.limit || ''), 10), 50);
  let entries;
  try {
    entries = fs.readdirSync(imageDir(), { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return 'no images yet';
    throw new ToolError(`cannot read the image folder (${err.code})`);
  }
  const files = entries
    .filter((e) => e.isFile() && /\.(png|jpe?g|webp)$/i.test(e.name))
    .map((e) => ({ name: e.name, st: fs.statSync(path.join(imageDir(), e.name)) }))
    .sort((x, y) => y.st.mtimeMs - x.st.mtimeMs);
  if (!files.length) return 'no images yet';
  return [
    `folder: ${process.env.GEMINI_HOST_PATH || imageDir()} (${files.length} images, newest first)`,
    ...files.slice(0, limit).map((f) => `${f.name}  ${Math.round(f.st.size / 1024)} KB`),
  ].join('\n');
}

async function toolStatus() {
  let key = 'ok';
  try {
    apiKey();
  } catch (err) {
    key = err.message;
  }
  const lines = [
    `api key: ${key}`,
    `pro model: ${flag('GEMINI_ENABLE_PRO') ? 'enabled' : 'disabled'}`,
    budgetLine(),
    'prices per image (USD, estimate without input and thinking tokens):',
  ];
  for (const [name, m] of Object.entries(MODELS)) {
    if (name === 'pro' && !flag('GEMINI_ENABLE_PRO')) continue;
    lines.push(`  ${name}: ${Object.entries(m.price).map(([s, p]) => `${s} ${p}`).join(', ')}`);
  }
  return lines.join('\n');
}

const s = (description) => (description ? { type: 'string', description } : { type: 'string' });

const TOOLS = [
  {
    name: 'generate_image',
    description: 'Generate or edit an image with Gemini. Costs real money: one call per wanted image, no retries unless the user asks. Saves a file and returns its name. To edit or use references, pass input_images (file names from the image folder).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: s('what to draw, or how to change the input images'),
        name: s('short label used in the file name'),
        aspect_ratio: { type: 'string', enum: RATIOS, description: 'default 1:1' },
        size: { type: 'string', enum: ['1K', '2K', '4K'], description: 'default 1K' },
        model: { type: 'string', enum: Object.keys(MODELS), description: 'default nano-banana; pro costs about 4x and may be disabled' },
        input_images: { type: 'array', items: { type: 'string' }, maxItems: MAX_INPUT_IMAGES },
      },
      required: ['prompt'],
    },
    run: toolGenerate,
  },
  {
    name: 'list_images',
    description: 'Newest images in the image folder.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
    run: toolListImages,
  },
  {
    name: 'status',
    description: 'API key check, today\'s spending against the daily limit, price list. Free.',
    inputSchema: { type: 'object', properties: {} },
    run: toolStatus,
  },
];

// -------------------------------------------------------------------- MCP

async function handleRequest(msg) {
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'gemini', version: '1.0.0' },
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
        const text = err instanceof ToolError ? err.message : `internal error (${(err && err.code) || 'error'})`;
        return { content: [{ type: 'text', text }], isError: true };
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

module.exports = { handleRequest, parseResult, TOOLS };

if (require.main === module) main();
