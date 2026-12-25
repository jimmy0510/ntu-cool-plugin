#!/usr/bin/env node
// login.mjs — 只用手機就能完成的加密登入（電腦端接收程式）
//   node login.mjs
// 1. 產生一次性 RSA-OAEP 金鑰。私鑰不可匯出、只在記憶體；5 分鐘後或收到第一筆密文後（不論成敗）即丟棄。
// 2. stdout 只印 session id 與公鑰，並把填好公鑰的表單寫到 ~/.ntu-cool/login-form.html（裡面沒有機密）。
// 3. 使用者在手機的私人 Artifact 送出表單：頁面在瀏覽器內加密，用使用者自己的 Google Drive 連接器存成檔案。
// 4. 檔案經 Google 雲端硬碟電腦版同步到這台電腦，本程式讀到就刪除、驗證、解密，登入台大 SSO 一次
//    （失敗不重試，免得帳號被鎖），再把 cookie 交給 create-token.mjs 換權杖。
// 帳密與 cookie 都不輸出、不存檔；雲端硬碟上只會出現密文。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const COOL = 'https://cool.ntu.edu.tw';
const ADFS = 'https://adfs.ntu.edu.tw';
const { subtle } = globalThis.crypto;
const ALG = { name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
export const TTL = 5 * 60_000;
const SKEW = 2 * 60_000; // 手機與電腦時鐘的容許誤差；真正的時效由本機的 deadline 決定

export async function openSession({ now = Date.now, ttl = TTL } = {}) {
  let { publicKey, privateKey } = await subtle.generateKey(ALG, false, ['encrypt', 'decrypt']);
  const sessionId = crypto.randomUUID();
  const created = now();
  return {
    sessionId,
    publicKey: Buffer.from(await subtle.exportKey('spki', publicKey)).toString('base64'),
    destroy() { privateKey = null; },
    async open(line) {
      const key = privateKey;
      privateKey = null; // 先作廢再解密：失敗也不能重試
      if (!key) throw new Error('金鑰已銷毀');
      if (now() - created >= ttl) throw new Error('已逾時');
      const text = line.trim();
      if (!/^[A-Za-z0-9+/]{512}$/.test(text)) throw new Error('密文格式不對（可能沒有複製完整）');
      let data;
      // JSON.parse 的錯誤訊息會夾帶原文，所以一律換成固定訊息
      try {
        data = JSON.parse(new TextDecoder().decode(await subtle.decrypt('RSA-OAEP', key, Buffer.from(text, 'base64'))));
      } catch { throw new Error('無法解密（不是這次的公鑰，或密文損壞）'); }
      if (data?.sessionId !== sessionId) throw new Error('session id 不符');
      if (!Number.isFinite(data.time) || data.time < created - SKEW || data.time > now() + SKEW) throw new Error('時間不符');
      const { account, password } = data;
      if (typeof account !== 'string' || typeof password !== 'string' || !account || !password) throw new Error('帳號或密碼是空的');
      return { account, password };
    },
  };
}

const decode = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, h, d, n) =>
  h ? String.fromCodePoint(parseInt(h, 16)) : d ? String.fromCodePoint(+d) : { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[n.toLowerCase()]);
const attr = (tag, name) => decode(tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))?.slice(1).find((v) => v !== undefined) ?? '');

function parseForm(html, base) {
  const tag = html.match(/<form\b[^>]*>/i)?.[0];
  if (!tag) return null;
  const fields = {};
  for (const [input] of html.matchAll(/<input\b[^>]*>/gi)) if (attr(input, 'name')) fields[attr(input, 'name')] = attr(input, 'value');
  return { action: new URL(attr(tag, 'action') || base, base), fields };
}

// 登入 SSO，回傳 NTU COOL 的 Cookie 標頭。錯誤訊息只用固定文字，不夾帶頁面內容或網址。
export async function ssoLogin({ account, password }, { cool = COOL, adfs = ADFS } = {}) {
  const jars = { [cool]: new Map(), [adfs]: new Map() };
  const cookies = (origin) => [...jars[origin]].map(([k, v]) => `${k}=${v}`).join('; ');

  async function go(url, form) {
    let body = form && new URLSearchParams(form);
    for (let hop = 0; hop < 10; hop++) {
      const { origin } = new URL(url);
      if (!jars[origin]) throw new Error('登入流程導向非預期的網站，已停止');
      const res = await fetch(url, {
        method: body ? 'POST' : 'GET', body, redirect: 'manual', signal: AbortSignal.timeout(20_000),
        headers: { Cookie: cookies(origin), Accept: 'text/html' },
      }).catch(() => { throw new Error('連不上登入網站'); });
      for (const line of res.headers.getSetCookie()) {
        const [, k, v] = line.match(/^([^=;]+)=([^;]*)/) ?? [];
        if (k) /max-age=0\b|expires=[^;]*\b19[67]\d\b/i.test(line) || !v ? jars[origin].delete(k.trim()) : jars[origin].set(k.trim(), v);
      }
      const next = res.headers.get('location');
      if (res.status < 300 || res.status >= 400 || !next) {
        if (!res.ok) throw new Error(`登入網站回應 HTTP ${res.status}`);
        return { url, html: await res.text() };
      }
      if (res.status === 307 || res.status === 308) throw new Error('登入流程要求重送表單，已停止');
      url = new URL(next, url).href;
      body = undefined;
    }
    throw new Error('登入流程重新導向太多次');
  }

  const page = await go(`${cool}/login/saml`);
  const login = parseForm(page.html, page.url);
  const names = Object.keys(login?.fields ?? {});
  const user = names.find((n) => n.endsWith('$UsernameTextBox'));
  const pass = names.find((n) => n.endsWith('$PasswordTextBox'));
  if (!user || !pass || login.action.origin !== adfs) throw new Error('台大登入頁和預期不同，沒有送出帳密');

  const reply = await go(login.action.href, { ...login.fields, [user]: account, [pass]: password });
  const saml = parseForm(reply.html, reply.url);
  if (!saml?.fields.SAMLResponse) {
    throw new Error(/PasswordTextBox/.test(reply.html) ? '台大沒有接受這組帳密' : '登入後的頁面和預期不同');
  }
  if (saml.action.origin !== cool) throw new Error('登入流程導向非預期的網站，已停止');
  const { SAMLResponse, RelayState } = saml.fields;
  const home = await go(saml.action.href, { SAMLResponse, ...(RelayState && { RelayState }) });
  if (new URL(home.url).origin !== cool || new URL(home.url).pathname.startsWith('/login') || !jars[cool].has('_csrf_token')) {
    throw new Error('SSO 通過了，但 NTU COOL 沒有登入成功');
  }
  return cookies(cool);
}

export function writeForm(session) {
  const dir = process.env.NTU_COOL_HOME || join(homedir(), '.ntu-cool');
  const file = join(dir, 'login-form.html');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, readFileSync(new URL('./login-form.html', import.meta.url), 'utf8')
    .replace('__SESSION_ID__', session.sessionId)
    .replace('__PUBLIC_KEY__', session.publicKey)
    .replace('expires: 0', `expires: ${Date.now() + TTL}`));
  return file;
}

// Google 雲端硬碟電腦版的「我的雲端硬碟」。自動找不到（例如 macOS）就用 NTU_COOL_DRIVE 指定。
export function driveDir() {
  const dir = process.env.NTU_COOL_DRIVE
    || [...'DEFGHIJKLMNOPQRSTUVWXYZ'].flatMap((d) => [`${d}:\\我的雲端硬碟`, `${d}:\\My Drive`]).find((p) => existsSync(p));
  if (!dir || !existsSync(dir)) throw new Error('找不到 Google 雲端硬碟資料夾，請先開啟雲端硬碟電腦版，或用 NTU_COOL_DRIVE 指定');
  return dir;
}

// 等同步過來的密文；讀到就刪檔。檔名要和 login-form.html 一致。
export async function waitForCipher(dir, sessionId, ttl = TTL) {
  const file = join(dir, `ntu-cool-login-${sessionId}.txt`);
  for (const deadline = Date.now() + ttl; Date.now() < deadline; await sleep(1000)) {
    let text = '';
    try { text = readFileSync(file, 'utf8').trim(); } catch {}
    if (text.length < 512) continue; // 還沒同步完
    try { rmSync(file); } catch {} // 刪不掉也無妨：金鑰用過就沒了
    return text;
  }
  throw new Error('已逾時，沒有收到密文');
}

if (import.meta.main) {
  let session;
  try {
    const dir = driveDir();
    session = await openSession();
    const form = writeForm(session);
    console.log(JSON.stringify({ sessionId: session.sessionId, publicKey: session.publicKey }));
    console.error(`表單：${form}\n等待手機送出（5 分鐘）…`);
    const cookie = await ssoLogin(await session.open(await waitForCipher(dir, session.sessionId)));
    // NTU_COOL_URL 寫死，cookie 不會因為環境變數被送到別的網站
    const { status } = spawnSync(process.execPath, [fileURLToPath(new URL('./create-token.mjs', import.meta.url)), '--save'], {
      stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, NTU_COOL_COOKIE: cookie, NTU_COOL_URL: COOL },
    });
    process.exitCode = status ?? 1;
  } catch (e) {
    console.error(`失敗：${e.message}。要再試請重新啟動。`);
    process.exitCode = 1;
  } finally { session?.destroy(); }
}
