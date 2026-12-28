// one-task: shows a person one task at a time. This computer only, no dependencies.
//   node server.mjs           start
//   node server.mjs --check   read tasks.json, say what is wrong, start nothing
// Settings: settings.json next to this file (see settings.example.json). Cards and answers: the folder named there.
// The agent writes tasks.json (new task = new id) and reads answers.jsonl. state.json is the page's memory.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';

// ---------- settings ----------
const HERE = import.meta.dirname, stopWith = why => { console.error(why); process.exit(1); };
const settings = { port: 4620, folder: 'my-tasks', run: false, runMinutes: 5 };
if (fs.existsSync(path.join(HERE, 'settings.json'))) {
  try { const s = JSON.parse(fs.readFileSync(path.join(HERE, 'settings.json'), 'utf8')); if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('it must be { ... }'); Object.assign(settings, s); }
  catch (e) { stopWith('settings.json is not good: ' + e.message); }
}
const PORT = settings.port, LIMIT = settings.runMinutes * 60 * 1000;
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) stopWith('settings.json: port must be a number from 1024 to 65535');
if (typeof settings.folder !== 'string' || !settings.folder.trim()) stopWith('settings.json: folder must be a text');
if (typeof settings.run !== 'boolean') stopWith('settings.json: run must be true or false');
if (!(settings.runMinutes > 0 && settings.runMinutes <= 60)) stopWith('settings.json: runMinutes must be a number up to 60');
const DIR = path.resolve(HERE, settings.folder.replace(/^~(?=$|[\\/])/, os.homedir())), at = f => path.join(DIR, f);
const HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
const TOKEN = crypto.randomBytes(32).toString('hex');
const TEXT_MAX = 2000, BODY_MAX = 16 * 1024;

// ---------- tasks.json ----------
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const isText = (s, max) => typeof s === 'string' && s.trim() !== '' && s.length <= max;
const isCommand = s => isText(s, 1000) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);      // one line, and no invisible characters that could hide a part of it
const isLink = u => { try { const x = new URL(u); return typeof u === 'string' && ['http:', 'https:'].includes(x.protocol) && !x.username && !x.password; } catch { return false; } };      // https://known.example@other.example opens other.example: refused

const CARDS_MAX = 1024 * 1024;
function cardsFile() {
  const s = fs.statSync(at('tasks.json'));
  if (!s.isFile()) throw new Error('it is not a file'); if (s.size > CARDS_MAX) throw new Error('it is bigger than 1 MB');
  return fs.readFileSync(at('tasks.json'), 'utf8');
}
function readTasks(raw) {                                              // throws with a plain reason when anything is wrong
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error('it must be a list [ ... ]');
  const ids = new Set();
  return list.map((t, i) => {
    const bad = why => { throw new Error(`task ${i + 1} (${t?.id ?? 'no id'}): ${why}`); };
    if (!t || typeof t !== 'object') bad('not an object');
    if (typeof t.id !== 'string' || !ID.test(t.id)) bad('id: letters, digits, - . _ only');
    if (ids.has(t.id)) bad('the same id twice'); ids.add(t.id);
    if (!isText(t.title, 120)) bad('title is missing or longer than 120');
    for (const k of ['text', 'what', 'button', 'ask', 'note', 'look']) if (t[k] !== undefined && !isText(t[k], 300)) bad(`${k} must be text, up to 300`);
    const links = t.links ?? [];
    if (!Array.isArray(links) || links.length > 4 || links.some(l => !isText(l?.label, 60) || !isLink(l?.url))) bad('links: up to 4, each { label, url }, http or https, no user name in the address');
    if (t.kind === 'link') { if (!isLink(t.url)) bad('url must start with http:// or https://, no user name in the address'); }
    else if (t.kind === 'choice') {
      const a = t.answers;
      if (!Array.isArray(a) || a.length < 2 || a.length > 4 || a.some(x => !isText(x, 60)) || new Set(a).size !== a.length) bad('answers: 2 to 4 different texts');
    } else if (t.kind === 'say') {
      if (!Array.isArray(t.steps) || !t.steps.length || t.steps.length > 12) bad('steps: 1 to 12');
      for (const s of t.steps) {
        if (!Array.isArray(s?.lines) || !s.lines.length || s.lines.some(x => !isText(x, 1000))) bad('each step needs lines: [texts]');
        for (const k of ['title', 'right', 'hint', 'copy', 'next']) if (s[k] !== undefined && !isText(s[k], 2000)) bad(`step ${k} must be text`);
      }
    } else if (t.kind === 'run') { if (!isCommand(t.command)) bad('command: one line, up to 1000, no invisible characters'); }
    else bad('kind must be link, choice, say or run');
    return { ...t, v: crypto.createHash('sha256').update(JSON.stringify(t)).digest('hex').slice(0, 12) };   // v = this exact wording
  });
}
function allowedFile() {                                               // broken or missing = nothing is allowed
  try { const a = JSON.parse(fs.readFileSync(at('allowed.json'), 'utf8')); return Array.isArray(a) ? a.filter(isCommand) : []; } catch { return []; }
}
// The commands the person said yes to, in the terminal, at this start. They stay in memory only:
// a line that somebody (or some agent) adds to allowed.json later does nothing until the next start and the next yes.
let approved = [];
async function approve() {
  if (!settings.run) return 'off';
  if (process.platform === 'win32') return 'off (it needs bash)';
  const list = [...new Set(allowedFile())];
  if (!list.length) return 'off (allowed.json has no commands)';
  if (!process.stdin.isTTY || !process.stdout.isTTY) return 'off (start it yourself in a terminal, there it asks you)';
  console.log(`The run button is turned on in settings.json. These commands could then run on this computer when you press it:\n\n${list.map((c, i) => `  ${i + 1}. ${c}`).join('\n')}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => process.exit(0));
  const word = await Promise.race([rl.question('Do you know every one of them? Type yes to allow them, anything else keeps the button off: '), new Promise(ok => rl.once('close', () => ok('')))]); rl.close();
  if (word.trim().toLowerCase() !== 'yes') return 'off';
  approved = list; return `on, ${list.length} command${list.length > 1 ? 's' : ''}`;
}

if (process.argv.includes('--check')) {
  try {
    const list = readTasks(cardsFile()), ok = settings.run ? allowedFile() : [];
    for (const t of list) if (t.kind === 'run' && !ok.includes(t.command)) console.log(`${t.id}: no run button (${settings.run ? 'the command is not in allowed.json' : 'it is off in settings.json'}), the person gets the command to copy`);
    console.log(`tasks.json is good: ${list.length} tasks`); process.exit(0);
  } catch (e) { console.log(e.code === 'ENOENT' ? `There is no ${at('tasks.json')} yet. Start the page once first: node server.mjs` : 'tasks.json is NOT good: ' + e.message); process.exit(1); }
}

// ---------- state ----------
const save = (file, text) => { const tmp = at(file + '.tmp'); fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, at(file)); };
const fresh = () => ({ now: null, out: {}, later: {}, step: {}, runs: {}, undo: null, seq: 0 });
let state = fresh();
const OUT = ['done', 'answer', 'hard', 'failed'];
const isMap = (o, ok) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.values(o).every(ok), isNum = Number.isInteger;
const goodState = s => isMap(s, () => true) && (s.now === null || typeof s.now === 'string') && isNum(s.seq) && isMap(s.out, x => OUT.includes(x)) && isMap(s.later, isNum) && isMap(s.step, x => isNum(x) && x >= 0)
  && isMap(s.runs, r => isMap(r, () => true) && isNum(r.n) && typeof r.c === 'string' && ['running', 'worked', 'failed', 'unknown'].includes(r.status) && (r.lines === undefined || Array.isArray(r.lines) && r.lines.every(l => typeof l === 'string')))
  && (s.undo === null || isMap(s.undo, () => true) && isNum(s.undo.seq) && [s.undo.id, s.undo.action, s.undo.text].every(x => typeof x === 'string') && (s.undo.later === null || isNum(s.undo.later)));
function loadState() {
  if (fs.existsSync(at('state.json'))) {
    try { const s = JSON.parse(fs.readFileSync(at('state.json'), 'utf8')); if (!goodState(s)) throw 0; state = s; return; }
    catch { fs.renameSync(at('state.json'), at(`state.broken-${Date.now()}.json`)); console.error('state.json was broken: put aside, the finished tasks come from answers.jsonl'); }
  }
  let raw = ''; try { raw = fs.readFileSync(at('answers.jsonl'), 'utf8'); } catch {}
  for (const line of raw.split('\n')) {
    let a; try { a = JSON.parse(line); } catch { continue; }
    if (typeof a?.id !== 'string' || !ID.test(a.id)) continue;
    if (OUT.includes(a.kind)) state.out[a.id] = a.kind; else if (a.kind === 'undo') delete state.out[a.id];
  }
}
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const saveState = () => save('state.json', JSON.stringify(state, null, 1));
const change = fn => { const before = structuredClone(state); try { fn(); pin(); saveState(); } catch (e) { state = before; throw e; } };
const stamp = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' '); };
function cut() {                                                       // the last line was half written (power off): the next one starts on its own line
  try { const f = fs.openSync(at('answers.jsonl'), 'r'), b = Buffer.alloc(1), n = fs.fstatSync(f).size; if (n) fs.readSync(f, b, 0, 1, n - 1); fs.closeSync(f); return n > 0 && b[0] !== 10 ? '\n' : ''; } catch { return ''; }
}
const log = (task, kind, more = {}) => fs.appendFileSync(at('answers.jsonl'), cut() + JSON.stringify({ time: stamp(), id: task.id, title: task.title, kind, ...more }) + '\n', { mode: 0o600 });

let tasks = [], seenRaw = null, live = null;                           // live = the one running command
const queue = () => {
  const open = tasks.filter(t => !has(state.out, t.id)), late = t => has(state.later, t.id);
  return [...open.filter(t => !late(t)), ...open.filter(late).sort((a, b) => state.later[a.id] - state.later[b.id])];
};
// the card on screen stays the same until the person acts, also when the agent puts a new task at the top of the file
const pin = () => { const q = queue(); if (!q.some(t => t.id === state.now)) state.now = q[0]?.id ?? null; };

// a result belongs to one command: when the agent puts a new command under the same id, it starts fresh
const mark = t => crypto.createHash('sha256').update(t.command ?? '').digest('hex').slice(0, 12);
const runOf = t => t && has(state.runs, t.id) && state.runs[t.id].c === mark(t) ? state.runs[t.id] : null;

// yes = this person allowed this command at this start; off = no run button at all; new = not on the list they said yes to
const can = t => approved.includes(t.command) ? 'yes' : approved.length ? 'new' : 'off';

function load() {
  let raw, wrong; try { raw = cardsFile(); } catch (e) { if (e.code === 'ENOENT') return; wrong = e; raw = 'wrong: ' + e.message; }
  if (raw === seenRaw) return;
  seenRaw = raw;
  try { if (wrong) throw wrong; tasks = readTasks(raw); } catch (e) { console.error(`${stamp()} tasks.json is not good, the last good one stays: ${e.message}`); return; }
  try { save('tasks.last-good.json', raw); change(() => {}); } catch (e) { console.error(e.message); }
}
function begin() {                                                     // only after the port is ours: a second start by mistake changes nothing
  loadState();
  try { const raw = fs.readFileSync(at('tasks.last-good.json'), 'utf8'); tasks = readTasks(raw); } catch {}
  load();
  for (const [id, r] of Object.entries(state.runs)) if (r.status === 'running') {      // the server stopped in the middle of a run
    r.status = 'unknown'; r.lines = [];
    log(tasks.find(t => t.id === id) ?? { id }, 'run', { text: 'the server stopped during the run, result not known', code: null, lines: [] });
  }
  change(() => {});
}

function view() {
  const q = queue(), task = q.find(t => t.id === state.now) ?? null, r = runOf(task);
  const u = state.undo && tasks.some(t => t.id === state.undo.id) ? { seq: state.undo.seq, action: state.undo.action, text: state.undo.text } : null;
  return { task, can: task?.kind === 'run' ? can(task) : null, step: task && has(state.step, task.id) ? state.step[task.id] : 0, run: r, busy: Boolean(live) && r?.status !== 'running',
    list: q.map(t => ({ id: t.id, title: t.title })), undo: u };
}

// ---------- the actions ----------
class No extends Error { constructor(code, why) { super(why); this.code = code; } }
const clean = s => { if (s === undefined || s === null) return ''; if (typeof s !== 'string' || s.length > TEXT_MAX) throw new No(400, 'text'); return s.trim(); };
function current(b) {                                                  // the press must be for the card that is on screen now, in the same words
  const t = queue().find(x => x.id === b.id);
  if (!t || t.id !== state.now || t.v !== b.v) throw new No(409, 'changed');
  return t;
}

function act(b) {
  if (b.action === 'undo') {
    const u = state.undo; if (!u || u.seq !== b.seq) throw new No(409, 'changed');
    log(tasks.find(t => t.id === u.id) ?? { id: u.id }, 'undo', { text: 'takes back: ' + u.action });
    return change(() => { delete state.out[u.id]; if (u.later === null) delete state.later[u.id]; else state.later[u.id] = u.later; state.now = u.id; state.undo = null; });
  }
  if (b.action === 'pick') {
    if (!queue().some(t => t.id === b.id)) throw new No(409, 'changed');
    return change(() => { state.now = b.id; });
  }
  const t = current(b);
  if (b.action === 'step') {
    if (t.kind !== 'say' || !Number.isInteger(b.step) || b.step < 0 || b.step > t.steps.length) throw new No(400, 'step');
    return change(() => { state.step[t.id] = b.step; });
  }
  if (!['done', 'later', 'hard', 'answer', 'failed'].includes(b.action)) throw new No(400, 'action');
  if (live === t.id && b.action !== 'later') throw new No(409, 'running');
  let text = clean(b.text), more = { text };
  const byHand = t.kind === 'run' && !runOf(t) && can(t) !== 'yes';          // no button: they ran it themselves, or not at all
  if (b.action === 'done' && (t.kind === 'run' ? runOf(t)?.status !== 'worked' && !byHand : t.kind !== 'link')) throw new No(409, 'not finished');
  if (b.action === 'done' && byHand) more = { text: 'the person says it is done, the page did not run it' };
  if (b.action === 'hard') { const note = clean(b.note); if (note) more.note = note; }                  // what they had typed on the card before
  if (b.action === 'answer') {
    if (t.kind === 'say') { if ((has(state.step, t.id) ? state.step[t.id] : 0) < t.steps.length - (t.ask ? 0 : 1)) throw new No(409, 'not finished'); }
    else if (t.kind !== 'choice' || !t.answers.includes(b.answer)) throw new No(400, 'answer');
    else more = { text: b.answer, note: text };
  }
  if (b.action === 'failed') {
    const s = runOf(t)?.status; if (s !== 'failed' && s !== 'unknown') throw new No(409, 'changed');
    more = { text: s === 'failed' ? 'left the line because the run did not work' : 'left the line, not known if the run worked' };
  }
  log(t, b.action, more);
  change(() => {
    state.seq++;
    state.undo = { seq: state.seq, id: t.id, action: b.action, text: b.action === 'answer' && t.kind === 'choice' ? b.answer : '', later: has(state.later, t.id) ? state.later[t.id] : null };
    if (b.action === 'later') state.later[t.id] = state.seq; else state.out[t.id] = b.action;
    state.now = null;                                                  // pin() takes the next one
  });
}

function run(b) {
  const t = current(b);
  if (t.kind !== 'run') throw new No(400, 'kind');
  if (live) throw new No(409, 'running');
  const c = mark(t), n = runOf(t)?.n ?? 0;
  if (b.seen !== n) throw new No(409, 'changed');                      // a second click, or an old tab: this press was already used
  if (runOf(t)?.status === 'unknown') throw new No(409, 'not known');     // the agent has to look first
  if (can(t) !== 'yes') { log(t, 'run-refused', { text: 'the person did not allow this command at the start' }); throw new No(403, 'not allowed'); }
  live = t.id;
  try { change(() => { state.runs[t.id] = { n: n + 1, c, status: 'running' }; }); } catch (e) { live = null; throw e; }

  let out = '', late = false, over = false;
  const child = spawn('/bin/bash', ['-lc', t.command], { cwd: os.homedir(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const stop = sig => { try { process.kill(-child.pid, sig); } catch {} };                       // the whole group, not only bash
  const timer = setTimeout(() => { late = true; stop('SIGTERM'); setTimeout(() => stop('SIGKILL'), 2000); }, LIMIT);
  for (const s of [child.stdout, child.stderr]) { s.setEncoding('utf8'); s.on('data', d => { out = (out + d).slice(-64 * 1024); }); }
  const end = code => {
    if (over) return; over = true; clearTimeout(timer); live = null; stopLive = null;
    const lines = out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split(/\r?\n|\r/).filter(l => l.trim()).slice(-20).map(l => l.slice(0, 500));
    const good = code === 0 && !late;
    try { log(t, 'run', { text: good ? 'worked' : late ? 'stopped: took too long' : 'did not work', code: late ? null : code, lines }); } catch (e) { console.error(e.message); }
    const result = { n: n + 1, c, status: good ? 'worked' : 'failed', why: late ? 'late' : '', lines };
    try { change(() => { state.runs[t.id] = result; }); } catch (e) { state.runs[t.id] = result; console.error(e.message); }
  };
  child.on('error', e => { out += e.message; end(null); });
  child.on('exit', code => { const w = setTimeout(() => end(code), 500); child.on('close', () => { clearTimeout(w); end(code); }); });   // a helper left in the background must not hold the page
  stopLive = () => { stop('SIGTERM'); };
}
let stopLive = null;
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { stopLive?.(); process.exit(0); });

// ---------- http ----------
const same = (a, b) => { const x = Buffer.from(String(a ?? '')), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const HEAD = { 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" };
const send = (res, code, body, more = {}) => { res.writeHead(code, { ...HEAD, 'Content-Type': 'application/json; charset=utf-8', ...more }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const body = req => new Promise((ok, no) => {
  let size = 0; const parts = [];
  req.on('data', d => { size += d.length; if (size > BODY_MAX) { no(new No(413, 'too long')); req.pause(); } else parts.push(d); });
  req.on('end', () => { try { const b = JSON.parse(Buffer.concat(parts).toString('utf8')); if (!b || typeof b !== 'object' || Array.isArray(b)) throw 0; ok(b); } catch { no(new No(400, 'json')); } });
  req.on('error', no);
});

const server = http.createServer(async (req, res) => {
  try {
    if (!HOSTS.includes(req.headers.host)) throw new No(403, 'host');                            // another name for this computer (DNS rebinding)
    const url = req.url;
    if (req.method === 'GET' && url === '/api/state') {                                          // GETs only read
      if (!same(req.headers['x-token'], TOKEN)) throw new No(403, 'token');
      return send(res, 200, view());
    }
    if (req.method === 'GET' && url.split('?')[0] === '/') {
      const nonce = crypto.randomBytes(16).toString('base64');
      const page = fs.readFileSync(path.join(HERE, 'index.html'), 'utf8').replaceAll('__NONCE__', nonce).replaceAll('__TOKEN__', TOKEN);
      return send(res, 200, page, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy':
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
    }
    if (req.method !== 'POST') throw new No(req.method === 'GET' ? 404 : 405, 'no such page');
    if (req.headers.origin !== 'http://' + req.headers.host) throw new No(403, 'origin');
    if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') throw new No(403, 'origin');
    if (!same(req.headers['x-token'], TOKEN)) throw new No(403, 'token');
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) throw new No(415, 'content type');
    const b = await body(req);
    load();
    if (url === '/api/act') act(b); else if (url === '/api/run') run(b); else throw new No(404, 'no such page');
    send(res, 200, view());
  } catch (e) {
    if (!(e instanceof No)) console.error(e);
    if (!res.headersSent) send(res, e instanceof No ? e.code : 500, { error: e instanceof No ? e.message : 'not saved' }, e.code === 413 ? { Connection: 'close' } : {});
  }
});
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use: the page is probably running already.` : e.message); process.exit(1); });

// the first start: make the folder, keep it out of git wherever it is, put the example cards in
// .one-task marks the folder as ours: files with the same names that another program made stay untouched
try {
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  if (!fs.statSync(DIR).isDirectory()) stopWith(`settings.json: folder is a file, not a folder: ${DIR}`);
  if (!fs.readdirSync(DIR).length) fs.writeFileSync(at('.gitignore'), '*\n');
  if (!fs.existsSync(at('.one-task'))) {
    const other = ['state.json', 'answers.jsonl', 'tasks.last-good.json'].find(f => fs.existsSync(at(f)));
    if (other) stopWith(`This folder already has a ${other} that one-task did not make: ${DIR}\nNothing was changed. Name a new, empty folder in settings.json.`);
    fs.writeFileSync(at('.one-task'), 'The cards and answers of one-task live in this folder.\n', { mode: 0o600 });
  }
} catch (e) { stopWith(`The folder ${DIR} can't be made or used (${e.code ?? e.message}). Name another one in settings.json.`); }
if (!['tasks.json', 'state.json', 'answers.jsonl'].some(f => fs.existsSync(at(f)))) fs.writeFileSync(at('tasks.json'), fs.readFileSync(path.join(HERE, 'examples.json')), { mode: 0o600 });
const button = await approve();
server.listen(PORT, '127.0.0.1', () => {
  begin(); setInterval(load, 1000);
  console.log(`Open this page:  http://localhost:${PORT}\nYour cards:      ${at('tasks.json')}\nYour answers:    ${at('answers.jsonl')}\nRun button:      ${button}\nStop:            Ctrl+C`);
});
