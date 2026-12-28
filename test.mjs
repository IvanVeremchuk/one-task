// node --test test.mjs   (no browser needed; a free port and a throwaway folder, never your own cards)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';

const HERE = import.meta.dirname, ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'one-task-test-')), wait = ms => new Promise(r => setTimeout(r, ms));
const running = new Set();
after(() => { for (const p of running) p.kill('SIGKILL'); fs.rmSync(ROOT, { recursive: true, force: true }); });

const freePort = async () => { for (;;) { const p = await new Promise(ok => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); }); if (p !== 4620) return p; } };
const until = async (what, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const x = await what(); if (x) return x; } throw new Error('waited too long'); };

let count = 0;
async function copyOf({ settings = {}, tasks, allowed } = {}) {
  const dir = path.join(ROOT, String(++count)), port = await freePort(), cards = path.join(dir, 'my-tasks'); fs.mkdirSync(dir);
  for (const f of ['server.mjs', 'index.html', 'examples.json']) fs.copyFileSync(path.join(HERE, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ port, ...settings }));
  const put = (f, x) => fs.writeFileSync(path.join(cards, f), typeof x === 'string' ? x : JSON.stringify(x));
  if (tasks) { fs.mkdirSync(cards); put('tasks.json', tasks); } if (allowed) put('allowed.json', allowed);
  const raw = (o, body) => new Promise(ok => { const q = http.request({ host: '127.0.0.1', port, ...o }, s => { let d = ''; s.on('data', x => d += x); s.on('end', () => ok({ code: s.statusCode, text: d, headers: s.headers })); }); q.on('error', e => ok({ code: e.code })); q.end(body); });
  const me = { dir, port, cards, put, raw, out: '', head: {},
    answers: () => { try { return fs.readFileSync(path.join(cards, 'answers.jsonl'), 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }); } catch { return []; } },
    async up(cmd = process.execPath, args = ['server.mjs'], say) {
      me.p = spawn(cmd, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] }); running.add(me.p); me.out = '';
      me.p.stdout.on('data', d => { me.out += d; if (say && me.out.includes('Type yes')) { me.p.stdin.write(say + '\n'); say = null; } }); me.p.stderr.on('data', d => { me.out += d; });
      await until(() => me.out.includes('Open this page')); await me.open();
    },
    async open() { const host = `localhost:${port}`, page = await raw({ path: '/', headers: { host } }); me.page = page; me.head = { host, origin: 'http://' + host, 'x-token': page.text.match(/TOKEN = '([0-9a-f]{64})'/)[1], 'content-type': 'application/json' }; },
    down: (sig = 'SIGTERM') => new Promise(ok => { me.p.on('exit', () => { running.delete(me.p); ok(); }); me.p.kill(sig); }),
    state: async () => JSON.parse((await raw({ path: '/api/state', headers: me.head })).text),
    post: (b, where = '/api/act', head = me.head) => raw({ method: 'POST', path: where, headers: head }, typeof b === 'string' ? b : JSON.stringify(b)),
    async act(action, more = {}) { const { task } = await me.state(); return me.post({ action, id: task?.id, v: task?.v, ...more }); },
    async run() { const { task, run } = await me.state(); return me.post({ id: task.id, v: task.v, seen: run?.n ?? 0 }, '/api/run'); } };
  return me;
}
const link = (id, more = {}) => ({ id, kind: 'link', title: id.toUpperCase(), url: 'https://example.com/', ...more });

test('first start: example cards, a private folder, the run button off', async () => {
  const s = await copyOf(); await s.up();
  assert.match(s.out, /Run button:\s+off\n/); assert.equal(fs.readFileSync(path.join(s.cards, '.gitignore'), 'utf8'), '*\n');
  const v = await s.state(); assert.deepEqual(v.list.map(t => t.id), ['example-choice', 'example-link', 'example-say']); assert.equal(v.task.id, 'example-choice');
  assert.equal((await s.act('answer', { answer: 'Purple' })).code, 400); assert.equal((await s.act('done')).code, 409);
  assert.equal((await s.act('answer', { answer: 'Blue', text: '<b>light</b>' })).code, 200); assert.equal(s.answers().at(-1).text, 'Blue'); assert.equal(s.answers().at(-1).note, '<b>light</b>');
  assert.equal((await s.act('done')).code, 200);
  assert.equal((await s.act('answer', { text: 'too early' })).code, 409);
  for (const step of [1, 2]) assert.equal((await s.act('step', { step })).code, 200);
  assert.equal((await s.act('answer', { text: 'Tuesday, 9' })).code, 200); assert.equal((await s.state()).task, null);
  await s.down();
});

test('later, too hard, undo, restart, changes while it runs, broken files', async () => {
  const s = await copyOf({ tasks: [link('a'), link('b'), link('c')] }); await s.up();
  await s.act('later'); assert.deepEqual((await s.state()).list.map(t => t.id), ['b', 'c', 'a']);
  await s.act('hard', { text: 'too long' }); assert.equal(s.answers().at(-1).kind, 'hard');
  let v = await s.state(); assert.equal(v.task.id, 'c'); await s.post({ action: 'undo', seq: v.undo.seq }); assert.equal(s.answers().at(-1).kind, 'undo'); assert.equal((await s.state()).task.id, 'b');
  await s.act('done'); await s.down(); await s.up(); assert.equal((await s.state()).task.id, 'c');
  s.put('tasks.json', [link('new'), link('a'), link('b'), link('c')]); await until(async () => (await s.state()).list.length === 3); assert.equal((await s.state()).task.id, 'c');
  for (const bad of ['[ { broken', [link('x', { url: 'javascript:alert(1)' })], [link('x', { url: 'https://known.example@other.example/' })], [{ id: 'x', kind: 'choice', title: 'X', answers: ['A', 'B'], links: [{ label: 'L', url: 'https://a:b@other.example/' }] }], ' '.repeat(1024 * 1024) + '[]', [link('x'), link('x')]]) { s.put('tasks.json', bad); await wait(1200); assert.equal((await s.state()).list.length, 3); }
  await s.down(); s.put('state.json', '{"out":[]}'); fs.appendFileSync(path.join(s.cards, 'answers.jsonl'), '{"half'); await s.up();
  assert.ok(!(await s.state()).list.some(t => t.id === 'b')); await s.act('done'); assert.equal(s.answers().at(-1).kind, 'done'); await s.down();
});

test('other websites cannot use it', async () => {
  const s = await copyOf({ tasks: [link('a')] }); await s.up(); const { task } = await s.state(), good = JSON.stringify({ action: 'done', id: 'a', v: task.v }), H = s.head, no = k => { const h = { ...H }; delete h[k]; return h; };
  assert.equal(s.page.headers['x-frame-options'], 'DENY'); assert.match(s.page.headers['content-security-policy'], /frame-ancestors 'none'/); assert.equal(s.page.headers['access-control-allow-origin'], undefined);
  for (const [head, code] of [[{ ...H, origin: 'https://evil.example' }, 403], [{ ...H, origin: 'http://localhost:3000' }, 403], [{ ...H, origin: 'null' }, 403], [no('origin'), 403], [no('x-token'), 403], [{ ...H, 'x-token': '0'.repeat(64) }, 403],
    [{ ...H, host: 'evil.example', origin: 'http://evil.example' }, 403], [{ ...H, 'sec-fetch-site': 'cross-site' }, 403], [{ ...H, 'content-type': 'text/plain' }, 415]]) assert.equal((await s.post(good, '/api/act', head)).code, code);
  for (const p of ['/api/act?action=done&id=a', '/api/run', '/my-tasks/tasks.json', '/settings.json']) assert.equal((await s.raw({ path: p, headers: H })).code, 404);
  assert.equal((await s.raw({ path: '/', headers: { host: 'evil.example' } })).code, 403); assert.equal((await s.raw({ path: '/api/state', headers: no('x-token') })).code, 403);
  assert.equal(s.answers().length, 0); assert.equal((await s.post(good)).code, 200);
  const outside = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal)?.address;
  if (outside) assert.equal(await new Promise(ok => { const c = net.connect({ host: outside, port: s.port, timeout: 1500 }, () => { c.destroy(); ok('open'); }); for (const e of ['error', 'timeout']) c.on(e, () => { c.destroy(); ok('closed'); }); }), 'closed');
  await s.down();
});

test('run: off as delivered, off without a person in a terminal, a hidden command is refused', async () => {
  const mark = path.join(ROOT, 'never'), command = `echo x > ${mark}`, tasks = [{ id: 'r', kind: 'run', title: 'R', command }];
  for (const settings of [{}, { run: true }]) {
    const s = await copyOf({ settings, tasks, allowed: [command] }); await s.up(); assert.match(s.out, /Run button:\s+off/); assert.equal((await s.state()).can, 'off');
    assert.equal((await s.run()).code, 403); assert.equal((await s.act('done')).code, 200); assert.match(s.answers().at(-1).text, /the page did not run it/); await s.down();
  }
  assert.ok(!fs.existsSync(mark));
  const s = await copyOf({ tasks: [link('a')] }); await s.up(); s.put('tasks.json', [{ ...tasks[0], command: 'echo ok\nrm x' }]); await wait(1200); assert.equal((await s.state()).task.id, 'a'); await s.down();
});

const python = process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty']).status === 0;
test('run: only what the person said yes to at the start', { skip: !python && 'needs python3 for a pretend terminal' }, async () => {
  const list = path.join(ROOT, 'list'), one = `echo x >> ${list}; echo hello`, tasks = [{ id: 'r1', kind: 'run', title: 'R1', command: one }, { id: 'r2', kind: 'run', title: 'R2', command: 'false' }, { id: 'r3', kind: 'run', title: 'R3', command: 'sleep 30' }, { id: 'r4', kind: 'run', title: 'R4', command: `echo sneaked >> ${list}` }];
  const tty = ['python3', ['-c', 'import pty,sys; pty.spawn(sys.argv[1:])', process.execPath, 'server.mjs']], ran = () => { try { return fs.readFileSync(list, 'utf8'); } catch { return ''; } };
  const no = await copyOf({ settings: { run: true }, tasks, allowed: [one] }); await no.up(...tty, 'no'); assert.equal((await no.run()).code, 403); await no.down();
  const s = await copyOf({ settings: { run: true, runMinutes: 0.02 }, tasks, allowed: [one, 'false', 'sleep 30'] }); await s.up(...tty, 'yes'); assert.ok(s.out.includes(one)); assert.match(s.out, /on, 3 commands/);
  assert.deepEqual((await Promise.all([s.run(), s.run(), s.run()])).map(r => r.code).sort(), [200, 409, 409]); await until(async () => (await s.state()).run?.status === 'worked'); assert.equal(ran(), 'x\n'); assert.equal(s.answers().at(-1).code, 0); await s.act('done');
  assert.equal((await s.act('done')).code, 409); await s.run(); await until(async () => (await s.state()).run?.status === 'failed'); assert.equal((await s.act('failed')).code, 200);
  await s.run(); await until(async () => (await s.state()).run?.why === 'late'); await s.act('failed');
  s.put('allowed.json', [one, 'false', 'sleep 30', tasks[3].command]); await wait(1200); assert.equal((await s.state()).can, 'new'); assert.equal((await s.run()).code, 403); assert.equal(s.answers().at(-1).kind, 'run-refused'); assert.equal(ran(), 'x\n');
  await s.down();
});

test('wrong settings stop the start, --check says what is wrong', async () => {
  for (const settings of [{ port: 80 }, { run: 'yes' }, { folder: '' }]) { const s = await copyOf({ settings }); const r = spawnSync(process.execPath, ['server.mjs'], { cwd: s.dir, encoding: 'utf8', timeout: 5000 }); assert.equal(r.status, 1); assert.match(r.stderr, /settings.json/); }
  const s = await copyOf({ tasks: [link('a'), { id: 'b', kind: 'nothing', title: 'B' }] }), check = () => spawnSync(process.execPath, ['server.mjs', '--check'], { cwd: s.dir, encoding: 'utf8' });
  assert.equal(check().status, 1); assert.match(check().stdout, /task 2 \(b\): kind/); s.put('tasks.json', [link('a')]); assert.equal(check().status, 0);
});

test('a folder of another program stays untouched, a folder that cannot be used is said in plain words', async () => {
  const start = dir => spawnSync(process.execPath, ['server.mjs'], { cwd: dir, encoding: 'utf8', timeout: 5000 });
  for (const f of ['state.json', 'answers.jsonl', 'tasks.last-good.json']) {
    const s = await copyOf(); fs.mkdirSync(s.cards); s.put(f, '{"theirs":1}'); const r = start(s.dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /did not make/); assert.deepEqual(fs.readdirSync(s.cards), [f]); assert.equal(fs.readFileSync(path.join(s.cards, f), 'utf8'), '{"theirs":1}');
  }
  const file = path.join(ROOT, 'a-file'); fs.writeFileSync(file, 'x');
  for (const [folder, words] of [[file, /is a file/], [path.join(file, 'deeper'), /can't be made/]]) { const s = await copyOf({ settings: { folder } }), r = start(s.dir); assert.equal(r.status, 1); assert.match(r.stderr, words); assert.doesNotMatch(r.stderr, /at .*server\.mjs/); }
  const s = await copyOf(), r = spawnSync(process.execPath, ['server.mjs', '--check'], { cwd: s.dir, encoding: 'utf8' }); assert.equal(r.status, 1); assert.match(r.stdout, /Start the page once first/);
});
