import { createRelay, CELL, FRAME_OUT, FRAME_STORED } from "./relay.js";

let n = 0;
const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } else { n++; console.log("ok  ", m); } };
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const mb = i => { const b = new Uint8Array(16); b[0] = i; return b; };
const cell = v => new Uint8Array(CELL).fill(v);
const SEND = (m, c) => cat([1], m, c), SUB = m => cat([2], m);
const ACK = (m, id) => { const f = new Uint8Array(21); f[0] = 3; f.set(m, 1); new DataView(f.buffer).setUint32(17, id); return f; };
const idOf = f => new DataView(f.buffer, f.byteOffset).getUint32(16);
const fast = { burst: 1e6, refillMs: 1, globalPerSec: 1e9 };
const client = r => { const got = []; const c = r.connect(f => got.push(f)); return { c, got }; };

{ // хранение, доставка, подтверждение
  const r = createRelay(fast), a = client(r), b = client(r);
  a.c.frame(SEND(mb(1), cell(7)));
  ok(a.got.length === 1 && a.got[0].length === FRAME_STORED, "отправитель получает «принято»");
  b.c.frame(SUB(mb(1)));
  ok(b.got.length === 1 && b.got[0].length === FRAME_OUT && b.got[0][20] === 7, "подписчик получает накопленную ячейку");
  b.c.frame(ACK(mb(1), idOf(b.got[0])));
  ok(r.stats().total === 0, "после ACK ячейка удалена");
  const b2 = client(r); b2.c.frame(SUB(mb(1)));
  ok(b2.got.length === 0, "подтверждённое не отдаётся повторно");
}
{ // неподтверждённое отдаётся снова (потеря соединения не теряет сообщение)
  const r = createRelay(fast), a = client(r), b = client(r);
  b.c.frame(SUB(mb(2))); a.c.frame(SEND(mb(2), cell(9)));
  ok(b.got.length === 1, "подписчику ячейка приходит сразу");
  b.c.close();
  const b2 = client(r); b2.c.frame(SUB(mb(2)));
  ok(b2.got.length === 1 && b2.got[0][20] === 9, "без ACK ячейка доставляется при новом подключении");
}
{ // несколько подписчиков
  const r = createRelay(fast), a = client(r), s1 = client(r), s2 = client(r);
  s1.c.frame(SUB(mb(3))); s2.c.frame(SUB(mb(3))); a.c.frame(SEND(mb(3), cell(5)));
  ok(s1.got.length === 1 && s2.got.length === 1, "ячейку получают оба подписчика");
  s1.c.frame(ACK(mb(3), idOf(s1.got[0])));
  const s3 = client(r); s3.c.frame(SUB(mb(3)));
  ok(s3.got.length === 0, "ACK одного подписчика удаляет ячейку для всех");
}
{ // ACK от неподписанного соединения игнорируется
  const r = createRelay(fast), a = client(r), x = client(r);
  a.c.frame(SEND(mb(4), cell(1)));
  x.c.frame(ACK(mb(4), 0));
  ok(r.stats().total === 1, "чужой ACK ничего не удаляет");
}
{ // некорректные кадры
  const r = createRelay(fast), a = client(r);
  const bad = [new Uint8Array(0), new Uint8Array(5), cat([2], mb(1), [0]), cat([1], mb(1), new Uint8Array(100)),
               cat([9], mb(1), cell(1)), cat([3], mb(1), [0, 0]), "строка", null];
  let threw = false;
  try { for (const f of bad) a.c.frame(f); } catch { threw = true; }
  ok(!threw && r.stats().boxes === 0 && r.stats().total === 0 && a.got.length === 0, "некорректные кадры молча игнорируются");
}
{ // лимиты
  let r = createRelay({ ...fast, maxPerBox: 3 }), a = client(r);
  for (let i = 0; i < 6; i++) a.c.frame(SEND(mb(1), cell(i)));
  ok(r.stats().total === 3, "лимит ячеек на ящик");

  r = createRelay({ ...fast, maxNewBoxes: 2 }); a = client(r);
  for (let i = 0; i < 6; i++) a.c.frame(SEND(mb(i), cell(1)));
  ok(r.stats().boxes === 2, "лимит ящиков, создаваемых одним соединением");

  r = createRelay({ ...fast, maxBoxes: 3 }); a = client(r);
  for (let i = 0; i < 10; i++) a.c.frame(SUB(mb(i)));
  ok(r.stats().boxes === 3, "глобальный лимит числа ящиков");

  r = createRelay({ ...fast, maxTotal: 4, maxNewBoxes: 100 }); a = client(r);
  for (let i = 0; i < 10; i++) a.c.frame(SEND(mb(i), cell(1)));
  ok(r.stats().total === 4, "глобальный лимит числа ячеек");

  r = createRelay({ ...fast, maxSubs: 3 }); a = client(r); const s = client(r);
  for (let i = 0; i < 6; i++) s.c.frame(SUB(mb(i)));
  for (let i = 0; i < 6; i++) a.c.frame(SEND(mb(i), cell(1)));
  ok(s.got.length === 3, "лимит подписок на соединение (лишние игнорируются)");

  r = createRelay({ burst: 20, refillMs: 1e9, globalPerSec: 1e9, maxPerBox: 1000 }); a = client(r);
  for (let i = 0; i < 100; i++) a.c.frame(SEND(mb(1), cell(1)));
  ok(r.stats().total === 20, "лимит скорости отправки на соединение");

  r = createRelay({ ...fast, globalPerSec: 5, maxPerBox: 1000, maxNewBoxes: 1000 });
  const many = Array.from({ length: 5 }, () => client(r));
  for (const x of many) for (let i = 0; i < 5; i++) x.c.frame(SEND(mb(1), cell(1)));
  ok(r.stats().total <= 6, "общий лимит скорости по всему серверу");
}
{ // уборка
  const r = createRelay(fast), a = client(r), s = client(r);
  s.c.frame(SUB(mb(1)));
  ok(r.stats().boxes === 1, "ящик с подпиской существует");
  s.c.close();
  ok(r.stats().boxes === 0, "пустой ящик удаляется при отключении подписчика");
  a.c.frame(SEND(mb(2), cell(1)));
  r.sweep(Date.now() + 8 * 864e5);
  ok(r.stats().total === 0 && r.stats().boxes === 0, "просроченные ячейки и пустые ящики убираются по TTL");
}
console.log(`\nТЕСТЫ РЕЛЕ ПРОШЛИ (${n})`);
