import { Messenger, MAX_MSG } from "./client.js";

const $ = s => document.querySelector(s);
const m = new Messenger(location.origin.replace(/^http/, "ws") + "/ws");

const history = new Map();      // id -> [{ me, text, t }] (только в памяти вкладки)
const unread = new Map();       // id -> число непрочитанных
const unverified = new Set();   // контакты, чей номер безопасности ещё не сверен
let current = null, vaultPass = null, myInvite = null;
const utf8 = new TextEncoder();

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const hm = t => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

let toastTimer;
function toast(text) {
  const t = $("#toast"); t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

function friendly(e, fallback) {
  const msg = String(e?.message || e);
  if (msg.includes("первого сообщения")) return "Соединение с контактом ещё устанавливается. Подождите несколько секунд и повторите.";
  if (msg.includes("собственное")) return "Это ваше собственное приглашение. Вставьте приглашение собеседника.";
  if (msg.includes("Неверное")) return "Приглашение не подошло. Сначала создайте своё (шаг 1), затем вставьте приглашение собеседника целиком.";
  return fallback || msg;
}

// ---------- отрисовка ----------
function renderContacts() {
  const ul = $("#contacts"); ul.replaceChildren();
  for (const [id, c] of m.contacts) {
    const li = el("li"), b = el("button", "contact"); b.type = "button";
    if (id === current) b.setAttribute("aria-current", "true");
    const last = (history.get(id) || []).at(-1);
    const who = el("span", "who");
    who.append(el("b", "", c.name), el("small", "", last ? (last.me ? "Вы: " : "") + last.text : "Нет сообщений"));
    b.append(el("span", "avatar", ([...c.name][0] || "?").toUpperCase()), who);
    const n = unread.get(id);
    if (n) b.append(el("span", "badge", String(n)));
    b.onclick = () => openChat(id);
    li.append(b); ul.append(li);
  }
  $("#noContacts").hidden = m.contacts.size > 0;
}

function renderChat() {
  const has = current && m.contacts.has(current);
  $("#welcome").hidden = !!has; $("#chat").hidden = !has;
  $("#app").dataset.view = has ? "chat" : "list";
  if (!has) return;
  const c = m.contacts.get(current);
  $("#chatName").textContent = c.name;
  $("#chatSafety").textContent = "Номер безопасности: " + c.safety;
  $("#verify").hidden = !unverified.has(current);
  $("#verifyNum").textContent = c.safety;
  const log = $("#log"); log.replaceChildren();
  const list = history.get(current) || [];
  if (!list.length) log.append(el("p", "hint", "Напишите первое сообщение. Если собеседник ещё не добавил вас, оно подождёт его на сервере."));
  for (const x of list) {
    const b = el("div", "msg " + (x.me ? "me" : "them"));
    b.append(el("span", "", x.text), el("time", "", hm(x.t)));
    log.append(b);
  }
  log.scrollTop = log.scrollHeight;
}

function openChat(id) {
  current = id; unread.delete(id);
  renderContacts(); renderChat();
  if (matchMedia("(min-width: 761px)").matches) $("#msg").focus();
}

function push(id, me, text) {
  if (!history.has(id)) history.set(id, []);
  history.get(id).push({ me, text, t: Date.now() });
  if (!me && id !== current) unread.set(id, (unread.get(id) || 0) + 1);
  renderContacts();
  if (id === current) renderChat();
}

// ---------- события мессенджера ----------
m.onStatus = s => { const e = $("#status"); e.dataset.state = s; e.textContent = s === "online" ? "на связи" : "нет связи"; };
m.onMessage = (_name, text, id) => push(id, false, text);

// ---------- отправка ----------
const box = $("#msg");
function autosize() { box.style.height = "auto"; box.style.height = Math.min(box.scrollHeight, 160) + "px"; }
function updateCount() {
  const n = utf8.encode(box.value).length;
  $("#count").textContent = n > MAX_MSG * 0.8 ? `${n} / ${MAX_MSG} байт` : "";
}
async function send() {
  const text = box.value.trim();
  if (!text || !current) return;
  if (utf8.encode(text).length > MAX_MSG) return toast(`Слишком длинное сообщение: максимум ${MAX_MSG} байт (около 900 русских букв).`);
  try { await m.send(current, text); } catch (e) { return toast(friendly(e)); }
  push(current, true, text);
  box.value = ""; autosize(); updateCount();
}
box.addEventListener("input", () => { autosize(); updateCount(); });
box.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
$("#send").onclick = send;
$("#back").onclick = () => { current = null; renderContacts(); renderChat(); };
$("#verified").onclick = () => { unverified.delete(current); renderChat(); };

// ---------- окно «Добавить контакт» ----------
document.querySelectorAll("[data-close]").forEach(b => { b.onclick = () => b.closest("dialog").close(); });

function showInvite() {
  $("#myInvite").hidden = $("#copyInvite").hidden = !myInvite;
  $("#mkInvite").hidden = !!myInvite;
  if (myInvite) $("#myInvite").textContent = myInvite;
}
$("#openAdd").onclick = () => {
  $("#theirInvite").value = ""; $("#contactName").value = "";
  showInvite(); $("#addDlg").showModal();
};
$("#mkInvite").onclick = async () => { myInvite = await m.newInvite(); showInvite(); };
$("#copyInvite").onclick = async () => {
  try { await navigator.clipboard.writeText(myInvite); toast("Приглашение скопировано. Отправьте его собеседнику."); }
  catch { toast("Не удалось скопировать. Выделите текст и скопируйте вручную."); }
};
$("#doAdd").onclick = async () => {
  if (!myInvite) return toast("Сначала создайте своё приглашение (шаг 1).");
  if (!$("#theirInvite").value.trim()) return toast("Вставьте приглашение собеседника (шаг 2).");
  try {
    const id = await m.accept($("#theirInvite").value, $("#contactName").value.trim() || "Контакт");
    myInvite = null; unverified.add(id);
    $("#addDlg").close(); openChat(id);
    toast("Контакт добавлен. Сверьте номер безопасности.");
  } catch (e) {
    toast(friendly(e, "Приглашение не распознано. Скопируйте его целиком, без лишних символов."));
  }
};

// ---------- окно «Сохранение» ----------
function vaultUI() {
  $("#vaultNew").hidden = !!vaultPass; $("#vaultOn").hidden = !vaultPass;
  $("#vaultState").textContent = vaultPass
    ? "Автосохранение включено: контакты и ключи обновляются в этом браузере."
    : "Сейчас ключи и контакты живут только пока открыта вкладка. Задайте пароль, чтобы сохранить их в этом браузере.";
}
$("#openVault").onclick = () => { vaultUI(); $("#vaultDlg").showModal(); };
$("#saveVault").onclick = async () => {
  const p = $("#vaultPass").value; if (!p) return toast("Введите пароль.");
  try { await m.save(p); vaultPass = p; $("#vaultPass").value = ""; vaultUI(); toast("Сохранено в этом браузере."); }
  catch { toast("Не удалось сохранить."); }
};
$("#saveNow").onclick = async () => { try { await m.save(vaultPass); toast("Сохранено."); } catch { toast("Не удалось сохранить."); } };
$("#changePass").onclick = async () => {
  const p = $("#newPass").value; if (!p) return toast("Введите новый пароль.");
  try { await m.save(p); vaultPass = p; $("#newPass").value = ""; toast("Пароль изменён. Старый больше не подходит."); }
  catch { toast("Не удалось сменить пароль."); }
};
$("#loadVault").onclick = async () => {
  const p = $("#vaultPass").value; if (!p) return toast("Введите пароль.");
  let has = false; try { has = !!localStorage.getItem("vault"); } catch {}
  if (!has) return toast("В этом браузере ничего не сохранено.");
  try {
    await m.load(p); vaultPass = p; $("#vaultPass").value = "";
    if (!m.contacts.has(current)) current = null;
    renderContacts(); renderChat(); vaultUI(); toast("Контакты загружены.");
  } catch { toast("Неверный пароль или данные повреждены."); }
};

// ---------- старт ----------
renderContacts(); renderChat(); vaultUI();
m.connect();
