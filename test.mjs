import { genKP, initSession, ratchetEnc, ratchetDec, CELL } from "./public/client.js";

const assert = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } else console.log("ok  ", m); };
const T = s => new TextEncoder().encode(s);
const txt = pt => pt && new TextDecoder().decode(pt.subarray(3, 3 + new DataView(pt.buffer, pt.byteOffset).getUint16(1)));

const A = { ik: await genKP(), spk: await genKP() }, B = { ik: await genKP(), spk: await genKP() };
const sa = await initSession(A, { ik: B.ik.pub, spk: B.spk.pub });
const sb = await initSession(B, { ik: A.ik.pub, spk: A.spk.pub });
assert(sa.init !== sb.init, "роли инициатор/ответчик разные");
// первым пишет инициатор (у ответчика цепочка отправки появляется после первого входящего)
const [I, R] = sa.init ? [sa, sb] : [sb, sa];

const c1 = await ratchetEnc(I, 0, T("привет"));
assert(c1.length === CELL, "ячейка фиксированного размера");
assert(txt(await ratchetDec(R, c1)) === "привет", "A -> B");
assert(await ratchetDec(R, c1) === null, "повтор (replay) отвергнут");

const r1 = await ratchetEnc(R, 0, T("ответ"));
assert(txt(await ratchetDec(I, r1)) === "ответ", "B -> A (DH-рэтчет)");

const m1 = await ratchetEnc(I, 0, T("one")), m2 = await ratchetEnc(I, 0, T("two")), m3 = await ratchetEnc(I, 0, T("three"));
assert(txt(await ratchetDec(R, m3)) === "three", "сообщение вне порядка (3-е первым)");
assert(txt(await ratchetDec(R, m1)) === "one", "пропущенное 1-е доставлено позже");
assert(txt(await ratchetDec(R, m2)) === "two", "пропущенное 2-е доставлено позже");

const bad = Uint8Array.from(await ratchetEnc(I, 0, T("x"))); bad[bad.length - 1] ^= 1;
const before = R.nr;
assert(await ratchetDec(R, bad) === null, "подделанная ячейка отвергнута");
assert(R.nr === before, "состояние не изменилось после подделки");

const good = await ratchetEnc(I, 0, T("после подделки"));
assert(txt(await ratchetDec(R, good)) === "после подделки", "сессия жива после атаки");

let ok = true;
for (let i = 0; i < 20; i++) {
  const x = await ratchetEnc(i % 2 ? I : R, 0, T("m" + i));
  ok &&= txt(await ratchetDec(i % 2 ? R : I, x)) === "m" + i;
}
assert(ok, "20 сообщений в обе стороны");
console.log("ВСЕ ТЕСТЫ ПРОШЛИ");
