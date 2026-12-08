// server.js — HTTP + WebSocket-обвязка вокруг relay.js. Не знает пользователей, отправителей и содержимого.
// Хранит только зашифрованные ячейки по случайным идентификаторам ящиков, ТОЛЬКО в RAM. Ничего не логирует.
// Запуск: npm i && node server.js  (слушает 127.0.0.1; наружу — только через Tor onion service)
import http from "node:http";
import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import { createRelay, FRAME_IN } from "./relay.js";

const PORT = +process.env.PORT || 8080;
const MAX_CONN = 2000, MAX_BUFFERED = 1 << 20;

const FILES = {
  "/": ["index.html", "text/html"],
  "/app.js": ["app.js", "text/javascript"],
  "/client.js": ["client.js", "text/javascript"],
  "/style.css": ["style.css", "text/css"],
};
const HEAD = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const server = http.createServer((req, res) => {
  const f = FILES[req.url.split("?")[0]];
  if (!f) return void res.writeHead(404, HEAD).end();
  res.writeHead(200, { ...HEAD, "Content-Type": f[1] + "; charset=utf-8" })
     .end(readFileSync(new URL("./public/" + f[0], import.meta.url)));
});

// Принимаем WebSocket только со страницы нашего же сервера (защита от чужих сайтов)
const sameOrigin = req => {
  const o = req.headers.origin;
  if (!o) return false;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
};

const relay = createRelay();
const wss = new WebSocketServer({
  server, path: "/ws", maxPayload: FRAME_IN, perMessageDeflate: false,
  verifyClient: ({ req }) => sameOrigin(req),
});

wss.on("connection", ws => {
  if (wss.clients.size > MAX_CONN) return ws.terminate();
  const conn = relay.connect(buf => {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > MAX_BUFFERED) return ws.terminate();   // медленный получатель не раздувает память
    ws.send(buf);
  });
  ws.on("message", (data, isBinary) => { if (isBinary && data instanceof Uint8Array) conn.frame(data); });
  ws.on("close", () => conn.close());
  ws.on("error", () => {});
});

setInterval(() => relay.sweep(), 60000).unref();
server.listen(PORT, "127.0.0.1");                                  // никаких логов
