// node login.test.mjs — 全部使用假帳密與本機假伺服器，不會連到台大
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSession, ssoLogin, TTL, waitForCipher } from './login.mjs';

const { subtle } = crypto;
const FAKE = { account: 'fake-user', password: 'fake-密碼-"\\-123' };
async function seal(publicKey, payload) {
  const key = await subtle.importKey('spki', Buffer.from(publicKey, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt']);
  assert.equal(key.algorithm.modulusLength, 3072);
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return Buffer.from(await subtle.encrypt('RSA-OAEP', key, new TextEncoder().encode(raw))).toString('base64');
}
const good = (s, extra) => ({ sessionId: s.sessionId, time: Date.now(), ...FAKE, ...extra });

let s = await openSession();
const ct = await seal(s.publicKey, good(s));
assert.deepEqual(await s.open(ct + '\r\n'), FAKE);
await assert.rejects(s.open(ct), /已銷毀/);                                   // 只能用一次

s = await openSession();
await assert.rejects(s.open('abc'), /格式/);
await assert.rejects(s.open(await seal(s.publicKey, good(s))), /已銷毀/);     // 失敗也作廢
s = await openSession();
await assert.rejects(s.open(await seal(s.publicKey, good(s, { sessionId: crypto.randomUUID() }))), /session id/);
s = await openSession();
await assert.rejects(s.open(await seal(s.publicKey, good(s, { time: Date.now() - 10 * 60_000 }))), /時間/);
s = await openSession();
await assert.rejects(s.open(ct), /無法解密/);                                 // 別次的公鑰
s = await openSession();
await assert.rejects(s.open(await seal(s.publicKey, 'SECRET not json')), (e) => !e.message.includes('SECRET'));
let t = Date.now();
s = await openSession({ now: () => t });
const late = await seal(s.publicKey, good(s));
t += TTL;
await assert.rejects(s.open(late), /逾時/);

// ── 假的 COOL 與 ADFS：欄位名稱和跳轉順序照 2026-12 的台大登入頁 ──
const listen = async (handler) => {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    handler(req, res, new URLSearchParams(body), body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
};
let posts = 0, evil = false;
const adfsMock = await listen((req, res, form) => {
  const loginPage = `<form method="post" action="/adfs/ls/?SAMLRequest=a%2Bb&amp;SigAlg=x" id="MainForm">
    <input type="hidden" name="__VIEWSTATE" value="/wE&#43;x=" />
    <input name="ctl00$ContentPlaceHolder1$UsernameTextBox" type="text" oninput="value=value.replace(/[^a-zA-Z0-9]/g,&#39;&#39;)" />
    <input name="ctl00$ContentPlaceHolder1$PasswordTextBox" type="password" />
    <input type="submit" name="ctl00$ContentPlaceHolder1$SubmitButton" value="登入" /></form>`;
  if (req.method === 'POST') {
    posts++;
    const ok = form.get('__VIEWSTATE') === '/wE+x=' && req.url.includes('a%2Bb&SigAlg=x')
      && form.get('ctl00$ContentPlaceHolder1$UsernameTextBox') === FAKE.account
      && form.get('ctl00$ContentPlaceHolder1$PasswordTextBox') === FAKE.password;
    if (!ok) return res.end(loginPage);
    return res.writeHead(302, { 'Set-Cookie': 'MSISAuth=yes; path=/adfs; HttpOnly', Location: req.url }).end();
  }
  if (!/MSISAuth=yes/.test(req.headers.cookie)) return res.end(loginPage);
  res.end(`<form method="POST" name="hiddenform" action="${evil ? 'http://127.0.0.1:1' : coolMock.origin}/login/saml">
    <input type="hidden" name="SAMLResponse" value="assertion&#x2B;1" /></form>`);
});
let seen;
const coolMock = await listen((req, res, form, raw) => {
  if (req.url === '/login/saml' && req.method === 'GET') {
    return res.writeHead(302, { 'Set-Cookie': '_csrf_token=first; path=/', Location: `${adfsMock.origin}/adfs/ls/?SAMLRequest=a%2Bb` }).end();
  }
  if (req.url === '/login/saml' && form.get('SAMLResponse') === 'assertion+1') {
    return res.writeHead(302, { 'Set-Cookie': ['canvas_session=s1; path=/; HttpOnly', '_csrf_token=second%3D; path=/'], Location: '/?login_success=1' }).end();
  }
  if (req.url === '/api/v1/users/self/tokens') {
    seen = { cookie: req.headers.cookie, csrf: req.headers['x-csrf-token'], raw };
    return res.end(JSON.stringify({ id: 7, visible_token: 'FAKE-TOKEN', purpose: 'claude-code' }));
  }
  res.end('dashboard');
});
const hosts = { cool: coolMock.origin, adfs: adfsMock.origin };

const cookie = await ssoLogin(FAKE, hosts);
assert.equal(cookie, '_csrf_token=second%3D; canvas_session=s1');
posts = 0;
await assert.rejects(ssoLogin({ ...FAKE, password: 'wrong-secret' }, hosts), (e) => /沒有接受/.test(e.message) && !e.message.includes('wrong-secret'));
assert.equal(posts, 1);                                                        // 密碼錯只送一次，不重試
evil = true;
await assert.rejects(ssoLogin(FAKE, hosts), /非預期的網站/);
await assert.rejects(ssoLogin(FAKE, { cool: coolMock.origin, adfs: 'http://127.0.0.1:1' }), /非預期的網站/);

// ── 子程序：cookie 能換到權杖；login.mjs 的 stdout 只有公鑰和 session id ──
const home = mkdtempSync(join(tmpdir(), 'ntu-cool-test-'));
const run = (file, args, env, onOut) => new Promise((resolve) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], { env: { ...process.env, NTU_COOL_HOME: home, ...env } });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; onOut?.(out, child); });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => resolve({ code, out, err }));
});
try {
  const saved = await run('./create-token.mjs', ['--save'], { NTU_COOL_COOKIE: cookie, NTU_COOL_URL: coolMock.origin });
  assert.equal(saved.code, 0, saved.err);
  assert.equal(seen.csrf, 'second=');
  assert.equal(seen.cookie, cookie);
  assert.match(readFileSync(join(home, 'token.env'), 'utf8'), /FAKE-TOKEN/);
  assert.ok(!(saved.out + saved.err).includes('FAKE-TOKEN'));

  let cipherFile;
  const live = await run('./login.mjs', [], { NTU_COOL_DRIVE: home }, async (out) => { // session id 錯的密文：在連網之前就被拒絕
    if (!out.endsWith('\n') || cipherFile) return;
    const { sessionId, publicKey } = JSON.parse(out);
    cipherFile = join(home, `ntu-cool-login-${sessionId}.txt`);
    writeFileSync(cipherFile, await seal(publicKey, good({ sessionId: 'wrong' })));
  });
  assert.ok(!existsSync(cipherFile));                                          // 讀過就刪
  await assert.rejects(waitForCipher(home, 'none', 10), /逾時/);
  assert.equal(live.code, 1);
  assert.match(live.err, /session id 不符/);
  assert.deepEqual(Object.keys(JSON.parse(live.out)), ['sessionId', 'publicKey']);
  for (const v of Object.values(FAKE)) assert.ok(!(live.out + live.err).includes(v));

  const html = readFileSync(join(home, 'login-form.html'), 'utf8');
  assert.ok(html.includes(JSON.parse(live.out).publicKey) && !/__[A-Z_]+__|expires: 0/.test(html));
  assert.doesNotMatch(html, /localStorage|sessionStorage|indexedDB|fetch\(|XMLHttpRequest|WebSocket|sendBeacon|https?:\/\//i);
} finally {
  rmSync(home, { recursive: true });
  for (const { server } of [coolMock, adfsMock]) { server.close(); server.closeAllConnections(); }
}
console.log('全部通過');
