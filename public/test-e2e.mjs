// Два настоящих клиента (Messenger) через настоящее ядро реле; WebSocket и localStorage подменены.
import { createRelay } from "./relay.js";
import { Messenger } from "./public/client.js";

const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } else console.log("ok  ", m); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(10); }
  console.error("FAIL: таймаут:", what); process.exit(1);
}

const relay = createRelay({ burst: 1e6, refillMs: 1, globalPerSec: 1e9 });
class FakeWS {
  static dropStored = false;
  constructor() {
    this.readyState = 0;
    this.conn = relay.connect(buf => {
      if (this.readyState !== 1) return;
      if (FakeWS.dropStored && buf.length === 24) return;          // имитируем потерянное «принято»
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      setTimeout(() => this.onmessage?.({ data: ab }), 0);
    });
    setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
  }
  send(d) { if (this.readyState !== 1) throw new Error("closed"); this.conn.frame(new Uint8Array(d)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.conn.close(); setTimeout(() => this.onclose?.(), 0); }
}
Object.defineProperty(globalThis, "WebSocket", { value: FakeWS, writable: true, configurable: true });
const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };

const mk = () => new Messenger("ws://test", { meanMs: 10, reconnectMs: 30, resendMs: 500 });
const sendWhenReady = (m, id, text) => until(async () => {
  try { await m.send(id, text); return true; }
  catch (e) { if (String(e.message).includes("Дождитесь")) return false; throw e; }
}, "цепочка отправки готова");

// ---- знакомство и обмен ----
const A = mk(), B = mk(), gotA = [], gotB = [];
A.onMessage = (_n, t) => gotA.push(t); B.onMessage = (_n, t) => gotB.push(t);
const invA = await A.newInvite(), invB = await B.newInvite();
const idB = await A.accept(invB, "Bob"), idA = await B.accept(invA, "Alice");
ok(A.contacts.get(idB).safety === B.contacts.get(idA).safety, "safety number у обоих совпадает");
A.connect(); B.connect();

await sendWhenReady(A, idB, "привет");
await until(() => gotB.includes("привет"), "A -> B");
await sendWhenReady(B, idA, "ответ");
await until(() => gotA.includes("ответ"), "B -> A");
ok(true, "сообщения ходят в обе стороны");

for (let i = 1; i <= 5; i++) await A.send(idB, "n" + i);
await until(() => gotB.filter(t => /^n\d$/.test(t)).length === 5, "5 сообщений");
ok(gotB.filter(t => /^n\d$/.test(t)).join() === "n1,n2,n3,n4,n5", "5 сообщений дошли по порядку");
await until(() => A.inflight.size === 0 && B.inflight.size === 0 && relay.stats().total < 4, "сервер подтвердил и очистился");
ok(true, "сервер принял всё («принято») и удалил подтверждённое");

// ---- получатель был офлайн ----
B.reconnectMs = 400; B.ws.close();
await A.send(idB, "пока тебя не было");
await until(() => gotB.includes("пока тебя не было"), "доставка после переподключения", 10000);
ok(true, "сообщение дождалось офлайн-получателя на сервере");

// ---- потерянное подтверждение «принято»: повторная отправка, но без дубликата у получателя ----
FakeWS.dropStored = true;
await A.send(idB, "дубль?");
await until(() => gotB.includes("дубль?"), "доставка при потере «принято»");
await sleep(80);
ok(A.inflight.size >= 1, "без «принято» ячейка остаётся в списке неподтверждённых");
FakeWS.dropStored = false;
await until(() => A.inflight.size === 0, "повторная отправка и подтверждение", 6000);
await sleep(200);
ok(gotB.filter(t => t === "дубль?").length === 1, "повторная отправка не создаёт дубликата у получателя");

// ---- хранилище: сохранение, загрузка, пароль ----
await A.save("pw1");
A.close(); await sleep(50);
const A2 = mk(); A2.onMessage = (_n, t) => gotA.push(t);
await A2.load("pw1");
ok(A2.contacts.size === 1 && [...A2.contacts.values()][0].name === "Bob", "контакты загрузились");
A2.connect();
await B.send(idA, "после перезагрузки");
await until(() => gotA.includes("после перезагрузки"), "B -> A2");
const idB2 = [...A2.contacts.keys()][0];
await A2.send(idB2, "я вернулся");
await until(() => gotB.includes("я вернулся"), "A2 -> B");
ok(true, "после загрузки из хранилища переписка продолжается (рэтчет сохранён)");

await A2.save("pw2");
const A3 = mk();
let rejected = false; try { await A3.load("pw1"); } catch { rejected = true; }
ok(rejected, "после смены пароля старый пароль не подходит");
await A3.load("pw2");
ok(A3.contacts.size === 1, "новый пароль подходит");

const A4 = mk(); await A4.newInvite(); await A4.accept(await mk().newInvite(), "Лишний");
ok(A4.contacts.size === 1, "(подготовка) в A4 есть посторонний контакт");
await A4.load("pw2");
ok(A4.contacts.size === 1 && [...A4.contacts.values()][0].name === "Bob", "load() заменяет контакты, а не смешивает");
let wrong = false; const before = A4.contacts.size; try { await A4.load("неверный"); } catch { wrong = true; }
ok(wrong && A4.contacts.size === before, "неверный пароль: ошибка и состояние не тронуто");

// ---- очередь исходящих переживает перезапуск ----
A2.reconnectMs = 60000; A2.ws.close(); await sleep(20);
await A2.send(idB2, "из очереди");
ok(A2.queue.length + A2.inflight.size >= 1, "сообщение ждёт в очереди (нет связи)");
A2.close();
const A5 = mk(); await A5.load("pw2"); A5.connect();
await until(() => gotB.includes("из очереди"), "очередь восстановлена и отправлена", 10000);
ok(true, "неотправленное сообщение пережило перезапуск");

[A3, A4, A5, B].forEach(x => x.close());
console.log("\nСКВОЗНЫЕ ТЕСТЫ ПРОШЛИ");
process.exit(0);
