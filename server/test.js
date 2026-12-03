'use strict';

// Startar servern och testar allt med låtsasklienter. Kör med: npm test

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const http = require('http');

if (typeof WebSocket === 'undefined') {
  console.error('Testet kräver Node 22 eller nyare (inbyggd WebSocket-klient).');
  process.exit(1);
}

const PORT = 18080;
const ADMIN_KEY = 'testnyckel';
const INTEREST_WAIT_MS = 1200;
const URL = `ws://localhost:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syncup-test-'));

class Client {
  constructor(url = URL) {
    this.ws = new WebSocket(url);
    this.msgs = [];
    this.waiters = [];
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      const i = this.waiters.findIndex((w) => w.type === m.type);
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m);
      else this.msgs.push(m);
    });
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', () => reject(new Error('Kunde inte ansluta')));
    });
  }
  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }
  expect(type, ms = 2500) {
    const idx = this.msgs.findIndex((m) => m.type === type);
    if (idx >= 0) return Promise.resolve(this.msgs.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { type, resolve };
      this.waiters.push(waiter);
      setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) {
          this.waiters.splice(i, 1);
          reject(new Error(`Timeout: väntade på "${type}"`));
        }
      }, ms);
    });
  }
  async expectNone(type, ms = 1200) {
    try {
      await this.expect(type, ms);
    } catch {
      return;
    }
    throw new Error(`Fick oväntat "${type}"`);
  }
  close() {
    this.ws.close();
  }
}

async function connect(url) {
  const c = new Client(url);
  await c.open();
  return c;
}

const ok = (text) => console.log('  ✓ ' + text);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function adminApi(pathname, body, key = ADMIN_KEY) {
  const res = await fetch(`http://127.0.0.1:${PORT}/admin/api/${pathname}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Admin-Key': key, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

// Unity skickar alltid med alla fält
const unityMsg = (fields) => ({
  type: '', name: '', password: '', text: '', sender: '', partner: '', reason: '', error: '', mode: '',
  online: 0, interests: [], common: [], on: false, bot: false, ...fields,
});

async function anonClient(mk) {
  const c = await mk();
  c.send({ type: 'anon' });
  c.name = (await c.expect('welcome')).name;
  return c;
}

// Maskad ram, som en riktig klient skickar
function maskedFrame(opcode, text, fin = true) {
  const payload = Buffer.from(text);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  const header = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length]);
  return Buffer.concat([header, mask, masked]);
}

// Rå TCP: handskakning och ett meddelande i två delar med en ping emellan
function rawProtocolTest() {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expected = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    const sock = net.connect(PORT, '127.0.0.1');
    let received = Buffer.alloc(0);
    let handshakeDone = false;
    const fail = (err) => {
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('Timeout i protokolltestet')), 3000);

    sock.on('error', fail);
    sock.on('connect', () => {
      sock.write(
        `GET / HTTP/1.1\r\nHost: localhost:${PORT}\r\nUpgrade: websocket\r\n` +
          `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    sock.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      const text = received.toString('latin1');
      if (!handshakeDone) {
        if (!text.includes('\r\n\r\n')) return;
        try {
          assert(text.startsWith('HTTP/1.1 101'));
          assert(text.includes('Sec-WebSocket-Accept: ' + expected));
        } catch (err) {
          return fail(err);
        }
        handshakeDone = true;
        received = Buffer.alloc(0);
        sock.write(maskedFrame(0x1, '{"type":"an', false)); // första delen
        sock.write(maskedFrame(0x9, 'x'));                    // ping mitt i meddelandet
        sock.write(maskedFrame(0x0, 'on"}', true));           // sista delen
        return;
      }
      const gotPong = received.includes(Buffer.from([0x8a, 0x01, 0x78]));
      if (gotPong && text.includes('"type":"welcome"')) {
        clearTimeout(timer);
        sock.destroy();
        resolve();
      }
    });
  });
}

async function startServer(env) {
  const child = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => d.toString().includes('lyssnar') && resolve());
    child.on('exit', () => reject(new Error('Servern startade inte')));
  });
  return child;
}

async function main() {
  const server = await startServer({
    PORT: String(PORT),
    DATA_DIR: dataDir,
    ADMIN_KEY,
    INTEREST_WAIT_MS: String(INTEREST_WAIT_MS),
    BOT_SPEED: '0.05',
    MAX_CONNECTIONS_PER_IP: '100', // testerna öppnar många anslutningar från samma dator
  });

  const sockets = [];
  const mk = async () => {
    const c = await connect();
    sockets.push(c);
    return c;
  };

  try {
    console.log('Anonymt läge');
    const a = await mk();
    const b = await mk();
    a.send({ type: 'anon' });
    b.send({ type: 'anon' });
    const wa = await a.expect('welcome');
    const wb = await b.expect('welcome');
    assert(/^Anonym#\d{4}$/.test(wa.name) && wa.name !== wb.name);
    ok(`anonyma namn: ${wa.name}, ${wb.name}`);

    a.send({ type: 'find' });
    b.send({ type: 'find' });
    const ma = await a.expect('matched');
    const mb = await b.expect('matched');
    assert.strictEqual(ma.partner, wb.name);
    assert.strictEqual(mb.partner, wa.name);
    ok('två anonyma matchas med varandra');

    a.send({ type: 'chat', text: 'hej där' });
    assert.strictEqual((await b.expect('chat')).text, 'hej där');
    assert.strictEqual((await a.expect('chat')).sender, wa.name);
    ok('meddelanden når båda');

    a.send({ type: 'chat', text: 'ring 070 123 45 67 eller @kalle på kalle@mail.se, fuck <b>' });
    const filtered = (await b.expect('chat')).text;
    assert(!/\d{3}/.test(filtered) && !filtered.includes('@') && !/fuck/i.test(filtered));
    assert(filtered.includes('[dolt]') && filtered.includes('****'));
    await a.expect('info'); // varning om dolt innehåll
    ok(`filter: "${filtered}"`);

    a.send({ type: 'next' });
    await b.expect('partner_left');
    await a.expect('searching');
    ok('"Nästa" meddelar den andra personen');

    b.send({ type: 'report', reason: 'testrapport' });
    assert(/sparats/.test((await b.expect('info')).text));
    const log = fs.readFileSync(path.join(dataDir, 'reports.log'), 'utf8');
    assert(log.includes(`Rapporterad användare: ${wa.name}`) && log.includes('hej där'));
    ok('rapport (även efter att samtalet slutat) skrivs till reports.log');

    const c = await mk();
    c.send({ type: 'anon' });
    await c.expect('welcome');
    c.send({ type: 'find' });
    assert.strictEqual((await c.expect('matched')).partner, wa.name);
    ok('ny person matchas direkt med den som sökte');
    c.close();
    await a.expect('partner_left');

    console.log('Konton');
    const al = await mk();
    const bo = await mk();
    al.send({ type: 'register', name: 'alice', password: 'hemligt1' });
    assert.strictEqual((await al.expect('auth_ok')).name, 'alice');
    bo.send({ type: 'register', name: 'bob', password: 'hemligt2' });
    await bo.expect('auth_ok');
    ok('registrering fungerar');

    const dup = await mk();
    dup.send({ type: 'register', name: 'ALICE', password: 'annatlosen' });
    assert(/upptaget/.test((await dup.expect('auth_error')).error));
    dup.send({ type: 'login', name: 'alice', password: 'fel lösen' });
    assert(/Fel/.test((await dup.expect('auth_error')).error));
    dup.send({ type: 'login', name: 'alice', password: 'hemligt1' });
    assert(/redan inloggat/.test((await dup.expect('auth_error')).error));
    dup.send({ type: 'register', name: 'Anonym1234', password: 'hemligt3' });
    assert(/reserverat/.test((await dup.expect('auth_error')).error));
    ok('upptaget namn, fel lösenord, dubbel inloggning och reserverade namn nekas');

    const usersFile = path.join(dataDir, 'users.json');
    for (let i = 0; i < 20 && !fs.existsSync(usersFile); i++) await sleep(50); // sparas strax efter
    const users = fs.readFileSync(usersFile, 'utf8');
    assert(!users.includes('hemligt1'));
    ok('lösenord sparas inte i klartext');

    const x = await mk();
    x.send({ type: 'anon' });
    await x.expect('welcome');
    x.send({ type: 'find' });
    al.send({ type: 'find' });
    await al.expectNone('matched');
    await x.expectNone('matched', 300);
    ok('anonym och konto blandas aldrig');

    bo.send({ type: 'find' });
    assert.strictEqual((await al.expect('matched')).partner, 'bob');
    await bo.expect('matched');
    ok('två konton matchas med varandra');

    for (let i = 0; i < 25; i++) al.send({ type: 'chat', text: 'spam ' + i });
    assert(/snabbt/.test((await al.expect('info', 3000)).text));
    ok('flodskydd aktiveras vid spam');

    console.log('Protokoll (egen WebSocket-implementation)');
    await rawProtocolTest();
    ok('handskakning, fragmenterade meddelanden och ping/pong fungerar');

    x.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const d = await mk();
    const e = await mk();
    d.send({ type: 'anon' });
    e.send({ type: 'anon' });
    await d.expect('welcome');
    await e.expect('welcome');
    d.send({ type: 'find' });
    e.send({ type: 'find' });
    await d.expect('matched');
    await e.expect('matched');
    const longText = 'å'.repeat(250); // 500 byte, kräver 16-bitars längdfält
    d.send({ type: 'chat', text: longText });
    assert.strictEqual((await e.expect('chat')).text, longText);
    ok('långa meddelanden (över 125 byte) skickas korrekt');


    console.log('syncBot');
    const solo = await anonClient(mk);
    solo.send({ type: 'find' });
    await solo.expect('searching');
    solo.send({ type: 'bot' });
    const mBot = await solo.expect('matched');
    assert.strictEqual(mBot.partner, 'syncBot');
    assert.strictEqual(mBot.bot, true);
    assert.strictEqual((await solo.expect('chat')).sender, 'syncBot');
    ok('man kan chatta med syncBot och får en hälsning');

    solo.send({ type: 'chat', text: 'hejdå' });
    await solo.expect('chat'); // eget meddelande
    assert.strictEqual((await solo.expect('typing')).on, true);
    assert(/Hejdå/.test((await solo.expect('chat')).text));
    ok('syncBot visar "skriver..." och svarar på det man skriver');

    solo.send({ type: 'next' });
    await solo.expect('searching');
    await solo.expectNone('chat', 400);
    ok('boten slutar svara när man trycker Nästa');
    solo.close();

    console.log('Intressen');
    const p = await anonClient(mk);
    const q = await anonClient(mk);
    const searchStart = Date.now(); // väntetiden räknas från när de första började söka
    p.send({ type: 'find', interests: ['musik', 'påhittat'] });
    q.send({ type: 'find', interests: ['spel'] });
    await p.expectNone('matched', 400);
    ok('olika intressen matchas inte direkt');

    const r = await anonClient(mk);
    r.send({ type: 'find', interests: ['spel', 'musik'] });
    const mr = await r.expect('matched');
    assert.deepStrictEqual(mr.common, [mr.partner === p.name ? 'musik' : 'spel']);
    ok(`gemensamt intresse matchas och skickas med (${mr.common[0]})`);

    const left = mr.partner === p.name ? q : p;
    const t = await anonClient(mk);
    t.send({ type: 'find', interests: ['djur'] });
    await left.expect('matched', INTEREST_WAIT_MS + 2500);
    assert(Date.now() - searchStart >= INTEREST_WAIT_MS - 50);
    ok('efter en stund matchas man med vem som helst');

    console.log('Skriver... och isbrytare');
    t.send({ type: 'typing', on: true });
    assert.strictEqual((await left.expect('typing')).on, true);
    t.send({ type: 'typing', on: false });
    assert.strictEqual((await left.expect('typing')).on, false);
    ok('"skriver..." skickas vidare till den andra');

    t.send({ type: 'icebreaker' });
    const iceT = await t.expect('icebreaker');
    const iceL = await left.expect('icebreaker');
    assert(iceT.text.endsWith('?') && iceT.text === iceL.text && iceT.sender === t.name);
    t.send({ type: 'icebreaker' });
    assert(/Vänta/.test((await t.expect('info')).text));
    ok('isbrytaren når båda, med spärr mot spam');

    console.log('Adminpanel');
    assert.strictEqual((await adminApi('state', null, 'fel')).status, 401);
    const page = await fetch(`http://127.0.0.1:${PORT}/admin?key=${ADMIN_KEY}`);
    assert(page.ok && (await page.text()).includes('<title>syncUp – Adminpanel</title>'));
    ok('adminpanelen kräver rätt nyckel');

    const { data: snap } = await adminApi('state');
    assert(snap.online >= 4 && snap.rooms.length >= 2 && snap.accounts.some((a) => a.name === 'alice'));
    assert(!JSON.stringify(snap.rooms).includes('hej där'));
    assert(snap.reports.length === 1 && snap.reports[0].includes('testrapport'));
    ok(`översikten visar ${snap.online} online, ${snap.rooms.length} chattar, konton och rapporter`);

    await adminApi('announce', { text: 'Testmeddelande' });
    assert.strictEqual((await t.expect('announce')).text, 'Testmeddelande');
    ok('meddelande till alla kommer fram');

    await adminApi('kick', { name: t.name });
    assert(/admin/.test((await t.expect('kicked')).text));
    await left.expect('partner_left');
    assert.strictEqual((await adminApi('kick', { name: 'finnsinte' })).status, 400);
    ok('kick kopplar bort användaren');

    await adminApi('ban', { name: 'bob' });
    await bo.expect('kicked');
    const banned = await mk();
    banned.send({ type: 'login', name: 'bob', password: 'hemligt2' });
    assert(/avstängt/.test((await banned.expect('auth_error')).error));
    await adminApi('unban', { name: 'bob' });
    banned.send({ type: 'login', name: 'bob', password: 'hemligt2' });
    await banned.expect('auth_ok');
    ok('avstängda konton kan inte logga in, och kan återställas');

    await adminApi('clear-reports', {});
    assert.strictEqual((await adminApi('state')).data.reports.length, 0);
    ok('rapporter kan rensas');

    console.log('Unity-appen');
    const u1 = await mk();
    const u2 = await mk();
    u1.send(unityMsg({ type: 'register', name: 'unityfan', password: 'hemligt1' }));
    u2.send(unityMsg({ type: 'register', name: 'webbfan', password: 'hemligt2' }));
    await u1.expect('auth_ok');
    await u2.expect('auth_ok');
    u1.send(unityMsg({ type: 'find', interests: ['musik', 'spel'] }));
    u2.send(unityMsg({ type: 'find', interests: ['musik'] }));
    const mu = await u1.expect('matched');
    assert.deepStrictEqual(mu.common, ['musik']);
    assert.strictEqual(mu.bot, false);
    u1.send(unityMsg({ type: 'typing', on: true }));
    assert.strictEqual((await u2.expect('typing')).on, true);
    u1.send(unityMsg({ type: 'chat', text: 'hej från unity' }));
    const fromUnity = await u2.expect('chat');
    assert.strictEqual(fromUnity.text, 'hej från unity');
    assert(Number.isInteger(fromUnity.id) && fromUnity.id >= 1);
    await u1.expect('chat'); // eget meddelande
    u1.send(unityMsg({ type: 'report', reason: 'Spam' }));
    assert(/sparats/.test((await u1.expect('info')).text));
    assert(fs.readFileSync(path.join(dataDir, 'reports.log'), 'utf8').includes('Orsak: Spam'));
    ok('meddelanden i Unitys format (alla fält med) fungerar hela vägen');

    console.log('Reaktioner');
    u2.send(unityMsg({ type: 'react', id: fromUnity.id, text: '♥' }));
    const r1 = await u1.expect('reaction');
    assert.deepStrictEqual([r1.id, r1.sender, r1.text], [fromUnity.id, 'webbfan', '♥']);
    await u2.expect('reaction');
    u2.send(unityMsg({ type: 'react', id: fromUnity.id, text: '★' }));
    assert.strictEqual((await u1.expect('reaction')).text, '★');
    u2.send(unityMsg({ type: 'react', id: fromUnity.id, text: '★' }));
    assert.strictEqual((await u1.expect('reaction')).text, '');
    ok('reaktion sätts, byts och tas bort (samma tecken igen)');

    u2.send(unityMsg({ type: 'react', id: fromUnity.id, text: '💩' }));
    u2.send(unityMsg({ type: 'react', id: 999, text: '♥' }));
    await u1.expectNone('reaction', 400);
    ok('okända tecken och meddelanden som inte finns ignoreras');

    console.log('Webbsidan');
    const home = await fetch(`http://127.0.0.1:${PORT}/`);
    assert(home.ok && (await home.text()).includes('<title>syncUp</title>'));
    assert((await fetch(`http://127.0.0.1:${PORT}/app.js`)).ok);
    assert.strictEqual((await fetch(`http://127.0.0.1:${PORT}/..%2Fusers.json`)).status, 404);
    assert.strictEqual((await fetch(`http://127.0.0.1:${PORT}/%E0`)).status, 404);
    assert((await fetch(`http://127.0.0.1:${PORT}/vendor/qrcode.js`)).ok);
    const { data: withUrls } = await adminApi('state');
    assert(Array.isArray(withUrls.joinUrls));
    ok('webbversionen och QR-biblioteket serveras, men inga filer utanför public/');

    console.log('Online-läge');
    const hostedPort = PORT + 1;
    const hosted = await startServer({
      PORT: String(hostedPort),
      DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'syncup-hosted-')),
      HOSTED: '1',
      PUBLIC_URL: 'https://syncup-test.onrender.com/',
      ADMIN_KEY,
      MAX_CONNECTIONS_PER_IP: '2',
    });
    try {
      const res = await fetch(`http://127.0.0.1:${hostedPort}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN_KEY } });
      assert.deepStrictEqual((await res.json()).joinUrls, ['https://syncup-test.onrender.com']);
      const wrong = await fetch(`http://127.0.0.1:${hostedPort}/admin/api/state`, { headers: { 'X-Admin-Key': 'fel' } });
      assert.strictEqual(wrong.status, 401);

      // max 2 per IP här, den tredje ska stängas
      const open = (port) => new Promise((resolve) => {
        const w = new WebSocket(`ws://localhost:${port}`);
        w.addEventListener('close', (ev) => resolve({ w, closed: ev.code }));
        w.addEventListener('open', () => setTimeout(() => resolve({ w, closed: null }), 300));
      });
      const c1 = await open(hostedPort);
      const c2 = await open(hostedPort);
      const c3 = await open(hostedPort);
      assert.deepStrictEqual([c1.closed, c2.closed, c3.closed], [null, null, 1008]);
      c1.w.close();
      c2.w.close();
    } finally {
      hosted.kill();
    }
    ok('online visas den publika adressen, och nyckeln krävs fortfarande');
    ok('för många anslutningar från samma IP stängs (kod 1008)');

    console.log('Start');
    const second = spawn('node', ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let secondOut = '';
    second.stdout.on('data', (d) => (secondOut += d));
    const secondCode = await new Promise((resolve) => second.on('exit', resolve));
    assert.strictEqual(secondCode, 1);
    assert(/används redan/.test(secondOut));
    ok('om servern redan körs avslutas den nya med ett tydligt meddelande');

    const logFile = path.join(dataDir, 'server.log');
    const logged = await startServer({ PORT: String(PORT + 4), DATA_DIR: dataDir, LOG_FILE: logFile });
    logged.kill();
    await new Promise((resolve) => logged.on('exit', resolve));
    assert(/lyssnar på port/.test(fs.readFileSync(logFile, 'utf8')));
    ok('loggen skrivs till LOG_FILE (för Unity)');

    console.log('Säkerhet');
    const homePage = await fetch(`http://127.0.0.1:${PORT}/`);
    assert(homePage.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
    assert.strictEqual(homePage.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(homePage.headers.get('referrer-policy'), 'no-referrer');
    ok('säkerhetsrubriker skickas');

    const adminPage = await fetch(`http://127.0.0.1:${PORT}/admin`);
    assert(adminPage.ok, 'sidan ska gå att ladda om utan nyckel i adressen');
    assert.strictEqual((await fetch(`http://127.0.0.1:${PORT}/admin/api/state?key=${ADMIN_KEY}`)).status, 401);
    ok('adminsidan laddas utan nyckel, men API:t kräver nyckeln i en rubrik (inte i adressen)');

    // 10 fel lösenord från samma IP, på flera anslutningar
    for (let round = 0; round < 2; round++) {
      const guesser = await mk();
      for (let i = 0; i < 5; i++) {
        guesser.send({ type: 'login', name: 'alice', password: 'gissning' + i });
        await guesser.expect('auth_error');
      }
    }
    const afterGuessing = await mk();
    afterGuessing.send({ type: 'login', name: 'alice', password: 'hemligt1' });
    assert(/För många felaktiga/.test((await afterGuessing.expect('auth_error')).error));
    ok('för många felaktiga inloggningar från samma IP spärras, även med nya anslutningar');

    const registrar = await mk();
    registrar.send({ type: 'register', name: 'femte', password: 'hemligt5' }); // femte kontot från den här IP:n
    await registrar.expect('auth_ok');
    const sixth = await mk();
    sixth.send({ type: 'register', name: 'sjatte', password: 'hemligt6' });
    assert(/För många nya konton/.test((await sixth.expect('auth_error')).error));
    ok('max fem nya konton per IP och timme');

    const big = await mk();
    const closeCode = new Promise((resolve) => big.ws.addEventListener('close', (ev) => resolve(ev.code)));
    big.ws.send('x'.repeat(5000));
    assert.strictEqual(await closeCode, 1009);
    ok('för stora meddelanden stänger anslutningen (kod 1009)');
  } finally {
    sockets.forEach((s) => s.close());
    server.kill();
  }
  await roomAndConversationTests();
  await databaseTests();
  console.log('\nAlla tester gick igenom.');
}

// Väntar tills ett meddelande av rätt typ uppfyller villkoret, hoppar över de andra
async function waitFor(client, type, match) {
  for (let i = 0; i < 20; i++) {
    const m = await client.expect(type);
    if (match(m)) return m;
  }
  return null;
}

// Egen server, så att kontona här inte krockar med gränsen på fem nya konton per IP
async function roomAndConversationTests() {
  const port = PORT + 6;
  const url = `ws://localhost:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syncup-rum-'));
  const env = { PORT: String(port), DATA_DIR: dir, ADMIN_KEY, MAX_CONNECTIONS_PER_IP: '100' };
  let server = await startServer(env);
  const sockets = [];
  const mk = async () => {
    const c = await connect(url);
    sockets.push(c);
    return c;
  };
  const account = async (name) => {
    const c = await mk();
    c.send({ type: 'register', name, password: 'hemligt1' });
    await c.expect('auth_ok');
    c.name = name;
    return c;
  };

  try {
    console.log('Ämnesrum');
    const lobby = await (await fetch(`http://127.0.0.1:${port}/api/lobby`)).json();
    assert(lobby.topics.some((t) => t.id === 'spel' && t.count === 0) && typeof lobby.question === 'string');
    ok('startsidan kan hämta antal online, ämnesrum och dagens fråga utan att ansluta');

    const r1 = await anonClient(mk);
    const r2 = await anonClient(mk);
    await r1.expect('topics');
    r1.send({ type: 'topic_join', topic: 'spel' });
    const joined1 = await r1.expect('topic_joined');
    assert.strictEqual(joined1.count, 1);
    r1.send({ type: 'chat', text: 'någon som spelar minecraft?' });
    const first = await r1.expect('chat');
    r1.send({ type: 'react', id: first.id, text: '★' });
    await r1.expect('reaction');

    r2.send({ type: 'topic_join', topic: 'spel' });
    const joined2 = await r2.expect('topic_joined');
    assert.strictEqual(joined2.count, 2);
    assert(joined2.history.some((h) => h.text === 'någon som spelar minecraft?' && h.sender === r1.name));
    assert.strictEqual((await r2.expect('reaction')).text, '★');
    const presence = await r1.expect('topic_presence');
    assert(presence.on && presence.name === r2.name && presence.count === 2);
    ok('man ser tidigare meddelanden och reaktioner när man går in, och de andra ser att man kom');

    r2.send({ type: 'chat', text: 'ja! ring 0701234567' });
    const seen = await r1.expect('chat');
    assert(seen.sender === r2.name && !/\d{6}/.test(seen.text));
    r2.send({ type: 'typing', on: true });
    assert.strictEqual((await r1.expect('typing')).sender, r2.name);
    ok('meddelanden filtreras och "skriver..." visar vem som skriver');

    assert(await waitFor(r1, 'topics', (m) => m.topics.find((t) => t.id === 'spel').count === 2));
    ok('alla får uppdaterat antal i rummen');

    r1.send({ type: 'report', reason: 'Spam' });
    assert(/Välj vem/.test((await r1.expect('info')).text));
    r1.send({ type: 'report', reason: 'Spam', target: r2.name });
    assert(/sparats/.test((await r1.expect('info')).text));
    ok('i ett ämnesrum rapporterar man en vald person');

    r2.send({ type: 'find', interests: [] });
    await r2.expect('searching');
    const left = await r1.expect('topic_presence');
    assert(!left.on && left.count === 1);
    r1.send({ type: 'topic_join', topic: 'finnsinte' });
    assert(/finns inte/.test((await r1.expect('info')).text));
    ok('man lämnar rummet när man börjar söka, och okända rum avvisas');

    // Unity skickar alla fält, även tomma history och target
    const unity = await mk();
    unity.send(unityMsg({ type: 'anon', history: [], topic: '', target: '', count: 0 }));
    const unityName = (await unity.expect('welcome')).name;
    unity.send(unityMsg({ type: 'topic_join', topic: 'musik', history: [], target: '', count: 0 }));
    assert.strictEqual((await unity.expect('topic_joined')).topic, 'musik');
    r1.send({ type: 'topic_join', topic: 'musik' });
    await r1.expect('topic_joined');
    unity.send(unityMsg({ type: 'chat', text: 'hej från unity', history: [], topic: '', target: '', count: 0 }));
    assert(await waitFor(r1, 'chat', (m) => m.sender === unityName && m.text === 'hej från unity'));
    ok('Unity kan gå in i ämnesrum och skriva där');

    console.log('Sparade chattar');
    const anna = await account('anna');
    const bea = await account('bea');
    const cia = await account('cia');
    await anna.expect('convs');

    const anon = await anonClient(mk);
    anon.send({ type: 'conv_list' });
    assert(/Logga in/.test((await anon.expect('conv_error')).error));
    anna.send({ type: 'conv_create', members: ['finnsinte'] });
    assert(/Hittade ingen/.test((await anna.expect('conv_error')).error));
    ok('bara inloggade kan ha sparade chattar, och bara med konton som finns');

    await bea.expect('convs');
    anna.send({ type: 'conv_create', members: ['BEA'] });
    const dm = await anna.expect('conv_history');
    assert(!dm.group && dm.title === 'bea');
    await anna.expect('convs');
    assert.strictEqual((await bea.expect('convs')).list.length, 1);
    anna.send({ type: 'conv_send', chat: dm.chat, text: 'hej bea!' });
    const got = await bea.expect('conv_msg');
    assert(got.chat === dm.chat && got.sender === 'anna' && got.text === 'hej bea!');
    await anna.expect('conv_msg');
    bea.send({ type: 'conv_list' });
    assert.strictEqual((await bea.expect('convs')).list[0].unread, 1);
    bea.send({ type: 'conv_open', chat: dm.chat });
    assert.strictEqual((await bea.expect('conv_history')).messages.length, 1);
    bea.send({ type: 'conv_list' });
    assert.strictEqual((await bea.expect('convs')).list[0].unread, 0);
    anna.send({ type: 'conv_create', members: ['bea'] });
    assert.strictEqual((await anna.expect('conv_history')).chat, dm.chat);
    ok('privat chatt: meddelanden kommer fram, olästa räknas och samma par får samma chatt');

    cia.send({ type: 'conv_send', chat: dm.chat, text: 'smyger in' });
    assert(/finns inte/.test((await cia.expect('conv_error')).error));
    ok('man kan inte skriva i någon annans chatt');

    anna.send({ type: 'conv_create', members: ['bea', 'cia'], title: 'Spelkvällen' });
    const group = await anna.expect('conv_history');
    assert(group.group && group.title === 'Spelkvällen' && group.members.length === 3);
    assert(/skapade gruppen/.test((await cia.expect('conv_msg')).text));
    cia.send({ type: 'conv_send', chat: group.chat, text: 'jag tar med snacks' });
    assert(await waitFor(bea, 'conv_msg', (m) => m.chat === group.chat && m.text === 'jag tar med snacks'));
    cia.send({ type: 'conv_leave', chat: group.chat });
    assert(await waitFor(anna, 'conv_msg', (m) => m.text === 'cia lämnade gruppen.'));
    ok('grupper: alla får meddelanden och man kan lämna');

    bea.send({ type: 'conv_rename', chat: group.chat, title: 'Spelkväll fredag' });
    assert(await waitFor(anna, 'conv_msg', (m) => m.text === 'bea döpte om gruppen till Spelkväll fredag.'));
    assert(await waitFor(anna, 'convs', (m) => m.list.some((c) => c.id === group.chat && c.title === 'Spelkväll fredag')));
    bea.send({ type: 'conv_rename', chat: dm.chat, title: 'hemlig' });
    assert(/Bara grupper/.test((await bea.expect('conv_error')).error));
    ok('alla i en grupp kan byta namn på den, men privata chattar har inget namn');

    bea.send({ type: 'conv_remove', chat: group.chat, name: 'anna' });
    assert(/Bara den som skapade/.test((await bea.expect('conv_error')).error));
    anna.send({ type: 'conv_add', chat: group.chat, name: 'cia' });
    assert(await waitFor(cia, 'convs', (m) => m.list.some((c) => c.id === group.chat)));
    anna.send({ type: 'conv_remove', chat: group.chat, name: 'cia' });
    assert(await waitFor(bea, 'conv_msg', (m) => m.text === 'anna tog bort cia.'));
    assert(await waitFor(cia, 'convs', (m) => !m.list.some((c) => c.id === group.chat)));
    cia.send({ type: 'conv_open', chat: group.chat });
    assert(/finns inte/.test((await cia.expect('conv_error')).error));
    ok('bara den som skapade gruppen kan ta bort folk, och den som tas bort kommer inte åt chatten');

    cia.send({ type: 'conv_create', members: ['anna', 'bea'], title: 'Tillfällig' });
    const temp = await waitFor(cia, 'conv_history', (m) => m.title === 'Tillfällig');
    assert.strictEqual(temp.owner, 'cia');
    cia.send({ type: 'conv_leave', chat: temp.chat });
    assert(await waitFor(anna, 'convs', (m) => m.list.some((c) => c.id === temp.chat && c.owner === 'anna')));
    ok('när den som skapade gruppen lämnar tar nästa person över');

    bea.send({ type: 'typing', on: true, chat: group.chat });
    const typing = await waitFor(anna, 'typing', (m) => m.chat === group.chat);
    assert(typing.on && typing.sender === 'bea');
    cia.send({ type: 'typing', on: true, chat: group.chat });
    await anna.expectNone('typing', 600);
    ok('"skriver..." syns i sparade chattar, men bara från de som är med');

    // Unity skickar alla fält, även de som inte används
    const unityConv = { history: [], topic: '', target: '', count: 0, chat: '', group: false, title: '', members: [], owner: '', messages: [], list: [], t: 0 };
    bea.send(unityMsg({ ...unityConv, type: 'conv_send', chat: dm.chat, text: 'från unity' }));
    assert(await waitFor(anna, 'conv_msg', (m) => m.chat === dm.chat && m.text === 'från unity'));
    bea.send(unityMsg({ ...unityConv, type: 'conv_create', members: ['anna'] }));
    assert.strictEqual((await waitFor(bea, 'conv_history', () => true)).chat, dm.chat);
    ok('Unity kan använda sparade chattar');

    await sleep(800); // chattarna sparas efter en kort fördröjning
    sockets.forEach((s) => s.close());
    sockets.length = 0;
    server.kill();
    await new Promise((resolve) => server.on('exit', resolve));
    server = await startServer(env);

    const annaAgain = await mk();
    annaAgain.send({ type: 'login', name: 'anna', password: 'hemligt1' });
    await annaAgain.expect('auth_ok');
    const saved = (await annaAgain.expect('convs')).list;
    assert(saved.some((c) => c.title === 'bea' && c.last.text === 'från unity'));
    assert(saved.some((c) => c.title === 'Spelkväll fredag' && c.members.length === 2));
    ok('chattarna finns kvar efter att servern startats om');
  } finally {
    sockets.forEach((s) => s.close());
    server.kill();
  }
}

// En låtsas-Upstash: tar emot ["GET", nyckel] och ["SET", nyckel, värde] som riktiga Upstash
function fakeRedis(port, token) {
  const data = new Map();
  const state = { data, broken: false };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const reply = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (state.broken) return reply(500, { error: 'trasig' });
      if (req.headers.authorization !== 'Bearer ' + token) return reply(401, { error: 'Unauthorized' });
      const [cmd, key, value] = JSON.parse(body);
      if (cmd === 'GET') return reply(200, { result: data.has(key) ? data.get(key) : null });
      if (cmd === 'SET') {
        data.set(key, value);
        return reply(200, { result: 'OK' });
      }
      reply(400, { error: 'okänt kommando' });
    });
  });
  return new Promise((resolve) => server.listen(port, () => resolve({ state, close: () => server.close() })));
}

// Online sparas konton och chattar i en databas i stället för filer, eftersom Render tömmer disken
async function databaseTests() {
  console.log('Databas (Upstash)');
  const port = PORT + 7;
  const token = 'testtoken';
  const redis = await fakeRedis(PORT + 8, token);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syncup-db-'));
  const env = {
    PORT: String(port),
    DATA_DIR: dir,
    ADMIN_KEY,
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${PORT + 8}`,
    UPSTASH_REDIS_REST_TOKEN: token,
  };
  const url = `ws://localhost:${port}`;
  let server = await startServer(env);
  const sockets = [];
  const login = async (type, name) => {
    const c = await connect(url);
    sockets.push(c);
    c.send({ type, name, password: 'hemligt1' });
    await c.expect('auth_ok');
    return c;
  };

  try {
    const dan = await login('register', 'dan');
    await login('register', 'eva');
    dan.send({ type: 'conv_create', members: ['eva'] });
    const chat = (await dan.expect('conv_history')).chat;
    dan.send({ type: 'conv_send', chat, text: 'sparas i databasen' });
    await dan.expect('conv_msg');
    const saved = () => redis.state.data.has('syncup:users') && redis.state.data.has('syncup:conversations');
    for (let i = 0; i < 30 && !saved(); i++) await sleep(100); // chattarna sparas en stund efter
    assert(saved());
    assert(!fs.existsSync(path.join(dir, 'users.json')) && !fs.existsSync(path.join(dir, 'conversations.json')));
    ok('konton och chattar sparas i databasen, inte som filer');

    redis.state.broken = true;
    dan.send({ type: 'conv_send', chat, text: 'sparas efter ett fel' });
    await dan.expect('conv_msg');
    await sleep(1000); // första försöket misslyckas
    redis.state.broken = false;
    const retried = () => (redis.state.data.get('syncup:conversations') || '').includes('sparas efter ett fel');
    for (let i = 0; i < 60 && !retried(); i++) await sleep(100);
    assert(retried());
    ok('misslyckas en skrivning försöker servern igen');

    sockets.forEach((s) => s.close());
    sockets.length = 0;
    server.kill();
    await new Promise((resolve) => server.on('exit', resolve));
    server = await startServer(env);
    const danAgain = await login('login', 'dan');
    const list = (await danAgain.expect('convs')).list;
    assert(list.some((c) => c.id === chat && c.last.text === 'sparas efter ett fel'));
    ok('allt finns kvar när servern startar om med tom disk');

    sockets.forEach((s) => s.close());
    sockets.length = 0;
    server.kill();
    await new Promise((resolve) => server.on('exit', resolve));
    server = null;
    redis.state.broken = true;
    await assert.rejects(startServer(env), /startade inte/);
    ok('svarar inte databasen startar servern inte, så att inget skrivs över med tomma listor');
  } finally {
    sockets.forEach((s) => s.close());
    if (server) server.kill();
    redis.close();
  }
}

main().catch((err) => {
  console.error('\nTEST MISSLYCKADES:', err.message);
  process.exit(1);
});
