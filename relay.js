// relay.js — ядро реле без зависимостей: ящики, подписки, подтверждения, лимиты. Всё только в RAM.
//
// Клиент -> сервер:  [op 1 SEND | 2 SUB | 3 ACK][mailbox 16][SEND: ячейка 2048 | ACK: id 4]
// Сервер -> клиент:  доставка  [mailbox 16][id 4][ячейка 2048]   (хранится до ACK или до TTL)
//                    «принято» [mailbox 16][первые 8 байт ячейки] (ответ отправителю на SEND)
export const CELL = 2048, MB = 16;
export const FRAME_IN = 1 + MB + CELL, FRAME_ACK_IN = 1 + MB + 4, FRAME_OUT = MB + 4 + CELL, FRAME_STORED = MB + 8;

const hex = b => { let s = ""; for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16); return s; };

export function createRelay(opts = {}) {
  const L = {
    ttl: 7 * 864e5,        // сколько хранить неподтверждённую ячейку
    maxPerBox: 200,        // ячеек в одном ящике
    maxTotal: 50000,       // ячеек всего
    maxBoxes: 100000,      // ящиков всего (в т.ч. пустых с подписчиками)
    maxSubs: 2048,         // подписок на одно соединение
    maxNewBoxes: 300,      // ящиков, которые одно соединение может создать отправкой
    burst: 20, refillMs: 200,   // лимит SEND на соединение: всплеск 20, затем ~5/сек
    globalPerSec: 2000,         // общий лимит SEND по всему серверу
    ...opts,
  };
  const boxes = new Map();   // hex(mailbox) -> { cells: [{id, t, cell}], subs: Set<conn>, next }
  let total = 0, gTokens = L.globalPerSec, gLast = Date.now();

  const newBox = k => { const b = { cells: [], subs: new Set(), next: 0 }; boxes.set(k, b); return b; };
  const dropIfEmpty = (k, b) => { if (!b.cells.length && !b.subs.size) boxes.delete(k); };
  const delivery = (mb, id, cell) => {
    const f = new Uint8Array(FRAME_OUT);
    f.set(mb, 0); new DataView(f.buffer).setUint32(MB, id); f.set(cell, MB + 4);
    return f;
  };

  function sub(conn, k, mb) {
    if (!conn.mine.has(k) && conn.mine.size >= L.maxSubs) return;
    let b = boxes.get(k);
    if (!b) { if (boxes.size >= L.maxBoxes) return; b = newBox(k); }
    conn.mine.add(k); b.subs.add(conn);
    for (const c of b.cells) conn.send(delivery(mb, c.id, c.cell));   // неподтверждённое отдаём заново
  }

  function ack(conn, k, id) {
    if (!conn.mine.has(k)) return;                                    // подтверждать может только подписчик
    const b = boxes.get(k); if (!b) return;
    const i = b.cells.findIndex(c => c.id === id);
    if (i >= 0) { b.cells.splice(i, 1); total--; }
  }

  function put(conn, k, mb, cell) {
    const now = Date.now();
    gTokens = Math.min(L.globalPerSec, gTokens + (now - gLast) * L.globalPerSec / 1000); gLast = now;
    conn.tokens = Math.min(L.burst, conn.tokens + (now - conn.last) / L.refillMs); conn.last = now;
    if (gTokens < 1 || conn.tokens < 1 || total >= L.maxTotal) return;
    let b = boxes.get(k);
    if (!b) {
      if (boxes.size >= L.maxBoxes || conn.created >= L.maxNewBoxes) return;
      b = newBox(k); conn.created++;
    }
    if (b.cells.length >= L.maxPerBox) return;
    gTokens--; conn.tokens--;
    const id = b.next; b.next = (b.next + 1) >>> 0;
    const stored = new Uint8Array(cell);                              // копия
    b.cells.push({ id, t: now, cell: stored }); total++;
    if (b.subs.size) { const f = delivery(mb, id, stored); for (const s of b.subs) s.send(f); }
    const ok = new Uint8Array(FRAME_STORED); ok.set(mb, 0); ok.set(stored.subarray(0, 8), MB);
    conn.send(ok);                                                    // «принято»
  }

  function handle(conn, f) {
    if (!(f instanceof Uint8Array) || f.length < 1 + MB) return;
    const op = f[0], mb = f.subarray(1, 1 + MB), k = hex(mb);
    if (op === 2 && f.length === 1 + MB) return sub(conn, k, mb);
    if (op === 3 && f.length === FRAME_ACK_IN) return ack(conn, k, new DataView(f.buffer, f.byteOffset, f.byteLength).getUint32(1 + MB));
    if (op === 1 && f.length === FRAME_IN) return put(conn, k, mb, f.subarray(1 + MB));
  }

  return {
    connect(send) {
      const conn = { send, mine: new Set(), tokens: L.burst, last: Date.now(), created: 0 };
      return {
        frame: f => handle(conn, f),
        close() {
          for (const k of conn.mine) { const b = boxes.get(k); if (b) { b.subs.delete(conn); dropIfEmpty(k, b); } }
          conn.mine.clear();
        },
      };
    },
    sweep(now = Date.now()) {
      for (const [k, b] of boxes) {
        const n = b.cells.length;
        b.cells = b.cells.filter(c => now - c.t < L.ttl);
        total -= n - b.cells.length;
        dropIfEmpty(k, b);
      }
    },
    stats: () => ({ boxes: boxes.size, total }),
  };
}
