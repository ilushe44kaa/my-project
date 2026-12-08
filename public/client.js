// client.js — E2E-ядро: X25519 + Double Ratchet + шифрованные заголовки + ячейки фиксированного размера
// Требуется браузер с WebCrypto X25519 (Chrome 133+, Firefox 130+, Safari 17+, Tor Browser на базе свежего Firefox).

const enc = new TextEncoder(), dec = new TextDecoder();
const X = { name: "X25519" };

// ---- размеры ячейки: [hiv 12][enc_header 40+16][biv 12][body_ct = plaintext + 16] = 2048 ----
export const CELL = 2048, HIV = 12, HLEN = 40, EH = HLEN + 16, BIV = 12;
export const BODY_PT = CELL - HIV - EH - BIV - 16;   // 1952 байта plaintext: type(1) len(2) data pad
export const MAX_MSG = BODY_PT - 3;
export const DELIVERY = 16 + 4 + CELL, STORED = 16 + 8;   // кадры сервер -> клиент: доставка и «принято»
const MAX_SKIP = 100, MAX_STORED_SKIPPED = 500;

// ---- утилиты ----
const b64u = {
  e: b => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
  d: s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)),
};
const hex = b => [...b].map(x => x.toString(16).padStart(2, "0")).join("");
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const rnd = n => crypto.getRandomValues(new Uint8Array(n));
const u01 = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const cmp = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const ZERO32 = new Uint8Array(32), NOAAD = new Uint8Array(0);
const epoch = () => Math.floor(Date.now() / 864e5);

// ---- примитивы ----
export async function genKP() {
  const kp = await crypto.subtle.generateKey(X, true, ["deriveBits"]);
  return { priv: kp.privateKey, pub: new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)) };
}
async function dh(priv, pubRaw) {
  const pub = await crypto.subtle.importKey("raw", pubRaw, X, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: pub }, priv, 256)); // нулевой результат => исключение
}
async function hkdf(ikm, salt, info, n) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(info) }, k, n * 8));
}
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
async function aes(key, iv, data, aad, decrypt = false) {
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [decrypt ? "decrypt" : "encrypt"]);
  return new Uint8Array(await crypto.subtle[decrypt ? "decrypt" : "encrypt"]({ name: "AES-GCM", iv, additionalData: aad }, k, data));
}
const kdfRK = async (rk, dhOut) => { const o = await hkdf(dhOut, rk, "rk", 64); return [o.slice(0, 32), o.slice(32)]; };
const kdfCK = async ck => [await hmac(ck, Uint8Array.of(1)), await hmac(ck, Uint8Array.of(2))]; // [messageKey, nextChainKey]
const mailbox = async (key, i) => (await hmac(key, enc.encode("mb" + i))).slice(0, 16);

// ---- сессия: стартовый обмен (3 DH) + Double Ratchet ----
export async function initSession(mine, theirs) {
  const init = cmp(mine.ik.pub, theirs.ik) < 0;
  const d1 = init ? await dh(mine.ik.priv, theirs.spk) : await dh(mine.spk.priv, theirs.ik);
  const d2 = init ? await dh(mine.spk.priv, theirs.ik) : await dh(mine.ik.priv, theirs.spk);
  const d3 = await dh(mine.spk.priv, theirs.spk);
  const sk = await hkdf(cat(d1, d2, d3), ZERO32, "sk", 32);
  const s = {
    init, skipped: new Map(), ns: 0, nr: 0, pn: 0, dhr: null, ckr: null, cks: null,
    hk: await hkdf(sk, ZERO32, "hk", 32),                                   // ключ шифрования заголовков
    inKey: await hkdf(sk, ZERO32, init ? "mb-i" : "mb-r", 32),              // из него — мои почтовые ящики
    outKey: await hkdf(sk, ZERO32, init ? "mb-r" : "mb-i", 32),             // и ящики собеседника
  };
  if (init) {
    s.dhs = await genKP(); s.dhr = theirs.spk;
    [s.rk, s.cks] = await kdfRK(sk, await dh(s.dhs.priv, s.dhr));
  } else { s.dhs = mine.spk; s.rk = sk; }
  return s;
}

export async function ratchetEnc(s, type, data) {
  if (!s.cks) throw new Error("Дождитесь первого сообщения от собеседника");
  const [mk, next] = await kdfCK(s.cks);
  const hdr = new Uint8Array(HLEN); hdr.set(s.dhs.pub, 0);
  const dv = new DataView(hdr.buffer); dv.setUint32(32, s.pn); dv.setUint32(36, s.ns);
  const hiv = rnd(HIV);
  const head = cat(hiv, await aes(s.hk, hiv, hdr, NOAAD));
  const pt = new Uint8Array(BODY_PT);
  pt[0] = type; new DataView(pt.buffer).setUint16(1, data.length);
  pt.set(data, 3); pt.set(rnd(BODY_PT - 3 - data.length), 3 + data.length); // паддинг внутри шифртекста
  const biv = rnd(BIV);
  const body = await aes(mk, biv, pt, head);                                  // заголовок привязан через AAD
  s.cks = next; s.ns++;
  return cat(head, biv, body);
}

async function skipKeys(s, until) {
  if (!s.ckr) throw new Error("no receiving chain");
  if (until - s.nr > MAX_SKIP) throw new Error("too many skipped");
  while (s.nr < until) {
    const [mk, next] = await kdfCK(s.ckr);
    s.skipped.set(hex(s.dhr) + ":" + s.nr, mk); s.ckr = next; s.nr++;
  }
}

// Возвращает plaintext или null. Состояние меняется ТОЛЬКО при успешной расшифровке.
export async function ratchetDec(st, cell) {
  try {
    if (cell.length !== CELL) return null;
    const s = { ...st, skipped: new Map(st.skipped) };
    const head = cell.subarray(0, HIV + EH), biv = cell.subarray(HIV + EH, HIV + EH + BIV), body = cell.subarray(HIV + EH + BIV);
    const hdr = await aes(s.hk, head.subarray(0, HIV), head.subarray(HIV), NOAAD, true);
    const dhPub = hdr.slice(0, 32), dv = new DataView(hdr.buffer, hdr.byteOffset);
    const pn = dv.getUint32(32), n = dv.getUint32(36);
    let mk;
    const sk = hex(dhPub) + ":" + n;
    if (s.skipped.has(sk)) { mk = s.skipped.get(sk); s.skipped.delete(sk); }
    else {
      if (!s.dhr || !eq(dhPub, s.dhr)) {
        if (s.ckr) await skipKeys(s, pn);
        s.pn = s.ns; s.ns = 0; s.nr = 0; s.dhr = dhPub;
        [s.rk, s.ckr] = await kdfRK(s.rk, await dh(s.dhs.priv, s.dhr));
        s.dhs = await genKP();
        [s.rk, s.cks] = await kdfRK(s.rk, await dh(s.dhs.priv, s.dhr));
      }
      await skipKeys(s, n);
      [mk, s.ckr] = await kdfCK(s.ckr); s.nr++;
    }
    const pt = await aes(mk, biv, body, head, true);
    while (s.skipped.size > MAX_STORED_SKIPPED) s.skipped.delete(s.skipped.keys().next().value);
    Object.assign(st, s);
    return pt;
  } catch { return null; }
}

async function safetyNumber(a, b) {
  const [x, y] = cmp(a, b) < 0 ? [a, b] : [b, a];
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", cat(x, y)));
  return [...Array(6)].map((_, i) => String(((h[i * 2] << 8) | h[i * 2 + 1]) % 100000).padStart(5, "0")).join(" ");
}

// ---- (де)сериализация для зашифрованного хранилища ----
const dumpKP = async k => ({ pub: b64u.e(k.pub), priv: await crypto.subtle.exportKey("jwk", k.priv) });
const loadKP = async o => ({ pub: b64u.d(o.pub), priv: await crypto.subtle.importKey("jwk", o.priv, X, true, ["deriveBits"]) });
const e64 = x => x ? b64u.e(x) : null, d64 = x => x ? b64u.d(x) : null;
const snapS = s => ({ ...s, skipped: new Map(s.skipped) });   // синхронная копия для согласованного снимка
async function dumpS(s) {
  return { init: s.init, rk: e64(s.rk), dhs: await dumpKP(s.dhs), dhr: e64(s.dhr), cks: e64(s.cks), ckr: e64(s.ckr),
    ns: s.ns, nr: s.nr, pn: s.pn, skipped: [...s.skipped].map(([k, v]) => [k, b64u.e(v)]),
    hk: e64(s.hk), inKey: e64(s.inKey), outKey: e64(s.outKey) };
}
async function loadS(o) {
  return { init: o.init, rk: d64(o.rk), dhs: await loadKP(o.dhs), dhr: d64(o.dhr), cks: d64(o.cks), ckr: d64(o.ckr),
    ns: o.ns, nr: o.nr, pn: o.pn, skipped: new Map(o.skipped.map(([k, v]) => [k, b64u.d(v)])),
    hk: d64(o.hk), inKey: d64(o.inKey), outKey: d64(o.outKey) };
}
async function vaultKey(pass, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 }, k,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// ---- мессенджер: транспорт, очередь с постоянной скоростью, подтверждения доставки ----
// Клиент -> сервер:  [op 1 SEND | 2 SUB | 3 ACK][mailbox 16][SEND: ячейка 2048 | ACK: id 4]
// Сервер -> клиент:  доставка  [mailbox 16][id 4][ячейка]  (лежит на сервере, пока мы не подтвердим)
//                    «принято» [mailbox 16][первые 8 байт ячейки]  (ответ на наш SEND)
export class Messenger {
  contacts = new Map(); pending = null; boxes = new Map();
  queue = [];              // кадры, ждущие отправки
  inflight = new Map();    // отправлено, но сервер ещё не ответил «принято»: ключ -> { frame, t }
  loop = rnd(16); loopHex = hex(this.loop); closed = false;
  onMessage = () => {}; onStatus = () => {};
  #vault = null; #saveQ = Promise.resolve(); #timers = [];

  constructor(url, { meanMs = 3000, reconnectMs = 3000, resendMs = 30000 } = {}) {
    Object.assign(this, { url, meanMs, reconnectMs, resendMs });
  }

  connect() {
    if (this.closed) return;
    const ws = this.ws = new WebSocket(this.url); ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      this.#requeue();                                   // всё, что сервер не подтвердил, уходит заново
      this.onStatus("online"); this.subscribe();
    };
    ws.onmessage = e => this.#recv(new Uint8Array(e.data));
    ws.onclose = () => {
      this.onStatus("offline");
      if (!this.closed) setTimeout(() => this.connect(), this.reconnectMs + u01() * this.reconnectMs);
    };
    if (!this.started) {
      this.started = true;
      this.#timers.push(setInterval(() => this.subscribe(), 36e5));
      this.#pump();
    }
  }

  close() { this.closed = true; this.#timers.forEach(clearInterval); this.ws?.close(); }

  #frame(op, mb, cell = NOAAD) { return cat(Uint8Array.of(op), mb, cell); }

  #requeue() {
    this.queue.unshift(...[...this.inflight.values()].map(v => v.frame));
    this.inflight.clear();
  }

  async subscribe() {
    if (this.ws?.readyState !== 1) return;
    this.ws.send(this.#frame(2, this.loop));
    const e = epoch();
    for (const [id, c] of this.contacts) {
      const from = Math.max(Math.min(c.lastEpoch ?? e, e) - 1, e - 14);   // ящики меняются раз в сутки
      for (let i = from; i <= e + 1; i++) {
        const mb = await mailbox(c.s.inKey, i);
        this.boxes.set(hex(mb), id);
        if (this.ws?.readyState === 1) this.ws.send(this.#frame(2, mb));
      }
      if (this.ws?.readyState === 1) c.lastEpoch = e;
    }
  }

  // Сериализация операций над одним контактом (иначе гонка состояния рэтчета)
  #locked(c, fn) { const p = (c.lock ?? Promise.resolve()).then(fn); c.lock = p.catch(() => {}); return p; }

  async #recv(f) {
    if (f.length === STORED) { this.inflight.delete(hex(f.subarray(16, 24))); return; }   // сервер принял нашу ячейку
    if (f.length !== DELIVERY) return;
    const mb = f.subarray(0, 16), id = f.subarray(16, 20), key = hex(mb);
    const ack = () => { if (this.ws?.readyState === 1) this.ws.send(cat(Uint8Array.of(3), mb, id)); };
    if (key === this.loopHex) return ack();                             // cover-ячейка вернулась к нам
    const cid = this.boxes.get(key), c = cid && this.contacts.get(cid);
    if (!c) return;
    try {
      await this.#locked(c, async () => {
        const pt = await ratchetDec(c.s, f.slice(20));
        if (!pt) return;                                                // повтор или мусор: просто подтверждаем
        const len = new DataView(pt.buffer, pt.byteOffset).getUint16(1);
        if (pt[0] === 0 && len <= pt.length - 3) this.onMessage(c.name, dec.decode(pt.subarray(3, 3 + len)), cid);
      });
      await this.#persist();                                            // сначала сохраняем состояние...
    } catch { return; }                                                 // ...ошибка: не подтверждаем, сервер отдаст ещё раз
    ack();                                                              // ...и только потом разрешаем серверу удалить
  }

  async send(id, text) {
    const data = enc.encode(text);
    if (data.length > MAX_MSG) throw new Error(`Максимум ${MAX_MSG} байт`);
    await this.#enqueue(id, 0, data);
  }

  async #enqueue(id, type, data) {
    const c = this.contacts.get(id); if (!c) throw new Error("нет такого контакта");
    await this.#locked(c, async () => {
      const mb = await mailbox(c.s.outKey, epoch());
      const cell = await ratchetEnc(c.s, type, data);
      this.queue.push(this.#frame(1, mb, cell));                        // состояние и очередь меняются под одним замком
    });
    await this.#persist().catch(() => {});
  }

  // Каждые ~meanMs (экспоненциально) уходит РОВНО одна ячейка: настоящая или cover.
  async #pump() {
    while (!this.closed) {
      await new Promise(r => setTimeout(r, -Math.log(1 - u01()) * this.meanMs));
      if (this.closed || this.ws?.readyState !== 1) continue;
      const now = Date.now();
      for (const [k, v] of this.inflight)                               // сервер долго молчит — отправляем повторно
        if (now - v.t > this.resendMs) { this.inflight.delete(k); this.queue.unshift(v.frame); }
      const real = this.queue.shift();
      if (real) {
        this.inflight.set(hex(real.subarray(17, 25)), { frame: real, t: now });
        this.ws.send(real);
        this.#persist().catch(() => {});
      } else this.ws.send(this.#frame(1, this.loop, rnd(CELL)));
    }
  }

  // ---- контакты: без аккаунтов, ключи одноразовые на каждый контакт; обмен приглашениями вне сервера ----
  async newInvite() {
    this.pending = { ik: await genKP(), spk: await genKP() };
    return b64u.e(cat(this.pending.ik.pub, this.pending.spk.pub));
  }

  async accept(theirInvite, name) {
    const t = b64u.d(theirInvite.trim());
    if (t.length !== 64 || !this.pending) throw new Error("Неверное приглашение или нет вашего приглашения");
    const theirs = { ik: t.slice(0, 32), spk: t.slice(32) };
    if (eq(theirs.ik, this.pending.ik.pub)) throw new Error("Это ваше собственное приглашение");
    const s = await initSession(this.pending, theirs);
    const id = hex(rnd(8));
    this.contacts.set(id, { name, s, safety: await safetyNumber(this.pending.ik.pub, theirs.ik) });
    this.pending = null;
    if (s.init) await this.#enqueue(id, 2, NOAAD);   // "hello": запускает цепочку, чтобы собеседник мог отвечать
    await this.subscribe();
    await this.#persist().catch(() => {});
    return id;
  }

  // ---- хранилище (локально, зашифровано паролем) ----
  // Снимок берём, держа замки ВСЕХ контактов: состояние рэтчетов и очередь отправки согласованы.
  async #snapshot() {
    const release = [];
    await Promise.all([...this.contacts.values()].map(c => new Promise(held => {
      this.#locked(c, () => new Promise(rel => { release.push(rel); held(); }));
    })));
    try {
      return {
        contacts: [...this.contacts].map(([id, c]) => [id, { name: c.name, safety: c.safety, lastEpoch: c.lastEpoch, s: snapS(c.s) }]),
        queue: [...[...this.inflight.values()].map(v => v.frame), ...this.queue].map(b64u.e),
      };
    } finally { release.forEach(r => r()); }
  }

  save(pass) { return this.#saveQ = this.#saveQ.catch(() => {}).then(() => this.#doSave(pass)); }

  async #doSave(pass) {
    if (!this.#vault || this.#vault.pass !== pass) {          // новый пароль => новая соль и новый ключ
      const salt = rnd(16);
      this.#vault = { salt, key: await vaultKey(pass, salt), pass };
    }
    const snap = await this.#snapshot();
    const contacts = await Promise.all(snap.contacts.map(async ([id, c]) => [id, { ...c, s: await dumpS(c.s) }]));
    const iv = rnd(12);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.#vault.key,
      enc.encode(JSON.stringify({ v: 2, contacts, queue: snap.queue }))));
    localStorage.setItem("vault", b64u.e(cat(this.#vault.salt, iv, ct)));
  }

  // После успешного save()/load() автосохранение включено: каждое изменение состояния пишется в хранилище
  async #persist() { if (this.#vault) await this.save(this.#vault.pass); }

  async load(pass) {
    const raw = b64u.d(localStorage.getItem("vault")), salt = raw.slice(0, 16);
    const key = await vaultKey(pass, salt);
    const data = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(16, 28) }, key, raw.slice(28))));
    const list = Array.isArray(data) ? data : data.contacts;
    const contacts = new Map();
    for (const [id, c] of list) contacts.set(id, { name: c.name, safety: c.safety, lastEpoch: c.lastEpoch, s: await loadS(c.s) });
    // Всё разобрано без ошибок — только теперь заменяем состояние целиком (старые контакты не остаются)
    this.contacts = contacts; this.boxes = new Map(); this.inflight = new Map();
    this.queue = (data.queue || []).map(x => b64u.d(x));
    this.#vault = { salt, key, pass };
    await this.subscribe();
  }
}
