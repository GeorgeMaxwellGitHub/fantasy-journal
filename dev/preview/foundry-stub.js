/**
 * Заглушка минимального окружения Foundry v14 для локального предпросмотра.
 * Это НЕ Foundry: имитируются только API, которых касается scripts/main.js
 * (Hooks, game, CONST, DialogV2, ui.notifications, fromUuid, <prose-mirror>, лист журнала).
 * Реальный DOM страницы повторяет разметку из docs/RESEARCH.md. Финальную проверку всё равно
 * делать в живом мире (особенно реальный ProseMirror, его тулбар здесь упрощён).
 */

/* ---------- Hooks ---------- */
const hookMap = new Map();
let hookId = 0;
globalThis.Hooks = {
  on(name, fn) { const id = ++hookId; (hookMap.get(name) ?? hookMap.set(name, new Map()).get(name)).set(id, fn); return id; },
  once(name, fn) { const id = this.on(name, (...a) => { this.off(name, id); fn(...a); }); return id; },
  off(name, id) { hookMap.get(name)?.delete(id); },
  callAll(name, ...args) { for (const fn of [...(hookMap.get(name)?.values() ?? [])]) fn(...args); }
};

/* ---------- i18n ---------- */
const lang = {};
async function loadLang(code) {
  for (const l of [code, "ru"]) {
    try { Object.assign(lang, await (await fetch(`/lang/${l}.json`)).json()); return; } catch { /* дальше */ }
  }
}
await loadLang(new URLSearchParams(location.search).get("lang") ?? "ru");

const fill = (s, data) => s.replace(/\{(\w+)\}/g, (_m, k) => data?.[k] ?? `{${k}}`);
const i18n = {
  lang: "ru",
  localize: key => lang[key] ?? key,
  format: (key, data) => fill(lang[key] ?? key, data)
};

/* ---------- Игра, константы ---------- */
const isGM = new URLSearchParams(location.search).get("role") !== "player";
globalThis.game = { ready: true, i18n, user: { isGM } };
globalThis.CONST = { JOURNAL_ENTRY_PAGE_FORMATS: { HTML: 1, MARKDOWN: 2 } };

/* ---------- Уведомления ---------- */
const toastBox = Object.assign(document.createElement("div"), { className: "stub-toasts" });
const toast = (level, msg) => {
  if (!toastBox.isConnected) document.body.append(toastBox);
  const el = Object.assign(document.createElement("div"), { className: `stub-toast ${level}`, textContent: msg });
  toastBox.append(el);
  setTimeout(() => el.remove(), 4000);
};
globalThis.ui = { notifications: { info: m => toast("info", m), warn: m => toast("warn", m), error: m => toast("error", m) } };

/* ---------- Диалоги ---------- */
const DialogV2 = {
  confirm({ window: w, content, yes, no }) {
    return new Promise(resolve => {
      const dlg = document.createElement("dialog");
      dlg.className = "stub-dialog";
      dlg.innerHTML = `<header>${w?.title ?? ""}</header><div class="body">${content}</div>
        <footer><button data-v="1">${yes?.label ?? "OK"}</button><button data-v="0">${no?.label ?? "Cancel"}</button></footer>`;
      dlg.addEventListener("click", ev => {
        const b = ev.target.closest("button[data-v]");
        if (!b) return;
        dlg.close(); dlg.remove(); resolve(b.dataset.v === "1");
      });
      dlg.addEventListener("cancel", () => { dlg.remove(); resolve(false); });
      document.body.append(dlg);
      dlg.showModal();
    });
  }
};

/* ---------- Лист журнала (упрощённая имитация JournalEntrySheet) ---------- */
const instances = new Map();
class JournalEntrySheet {
  constructor(entry, host) { this.entry = entry; this.host = host; this.rendered = false; this.state = 2; this.id = entry.id; instances.set(this.id, this); }
  get element() { return this.host.querySelector(".stub-journal"); }
  render() {
    const pages = [...this.entry.pages.values()].map(p => `
      <article class="journal-entry-page text level1 page" data-page-id="${p.id}">
        <div id="JournalEntryPageProseMirrorSheet-${p.id}-view">
          <header class="journal-page-header"><h1>${p.name}</h1></header>
          <section class="journal-page-content">${p.text.content}</section>
        </div>
        ${p.isOwner ? `<div class="edit-container"><button type="button" class="icon fa-solid fa-edit" data-action="editPage" title="Изменить">✎</button></div>` : ""}
      </article>`).join("");
    this.host.innerHTML = `
      <div class="stub-journal app window-app journal-sheet">
        <header class="window-header"><i>📖</i><h1 class="window-title">${this.entry.name}</h1></header>
        <div class="window-content"><div class="journal-entry-pages scrollable editable">${pages}</div></div>
      </div>`;
    this.rendered = true;
    Hooks.callAll("renderJournalEntrySheet", this, this.element);
  }
}

globalThis.foundry = {
  applications: {
    api: { DialogV2, ApplicationV2: { RENDER_STATES: { CLOSED: -1, CLOSING: -2, ERROR: -3, NONE: 0, RENDERING: 1, RENDERED: 2 } } },
    instances,
    sheets: { journal: { JournalEntrySheet } }
  },
  utils: { hasProperty: (o, k) => k.split('.').reduce((a, p) => (a && p in a ? a[p] : undefined), o) !== undefined, mergeObject: (a, b) => Object.assign(a, b), expandObject: o => o }
};

/* ---------- <prose-mirror> (упрощённый: тулбар-имитация + contenteditable) ---------- */
class StubProseMirror extends HTMLElement {
  static create({ value = "" } = {}) {
    const el = document.createElement("prose-mirror");
    el._value = value;
    return el;
  }
  connectedCallback() {
    if (this._built) return;
    this._built = true;
    const svg = d => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    const txt = (t, extra = "") => `<span class="tl-txt" ${extra}>${t}</span>`;
    const tools = [
      [svg('<path d="M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z"/>'), "bold", "Жирный"],
      [svg('<path d="M19 4h-9M14 20H5M15 4 9 20"/>'), "italic", "Курсив"],
      [svg('<path d="M6 4v7a6 6 0 0 0 12 0V4M4 20h16"/>'), "underline", "Подчёркнутый"],
      "|",
      [txt("H1"), "h1", "Заголовок 1"], [txt("H2"), "h2", "Заголовок 2"],
      "|",
      [svg('<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/>'), "ul", "Маркированный список"],
      [svg('<path d="M10 6h10M10 12h10M10 18h10M4 5l1.5-1v5M4 14.5a1.5 1.5 0 1 1 2.6 1L4 18.5h3"/>'), "ol", "Нумерованный список"],
      [svg('<path d="M4 6h16M4 12h16M4 18h10"/>').replace("M4 6h16M4 12h16M4 18h10", "M10 11H6a1 1 0 0 1-1-1V8a3 3 0 0 1 3-3M19 11h-4a1 1 0 0 1-1-1V8a3 3 0 0 1 3-3M5 11v1a4 4 0 0 0 4 4M14 11v1a4 4 0 0 0 4 4"), "quote", "Цитата"],
      [svg('<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>'), "link", "Ссылка"]
    ];
    this.innerHTML = `
      <div class="menu-container"><menu>${tools.map(t => t === "|" ? `<i class="sep"></i>` : `<button type="button" data-t="${t[1]}" title="${t[2]}">${t[0]}</button>`).join("")}</menu></div>
      <div class="editor-container"><div class="editor-content ProseMirror" contenteditable="true"></div></div>`;
    this.surface = this.querySelector(".ProseMirror");
    this.surface.innerHTML = this._value;
    this.addEventListener("mousedown", e => { if (e.target.closest(".menu-container button")) e.preventDefault(); });
    this.addEventListener("click", e => {
      const b = e.target.closest("button[data-t]");
      if (!b) return;
      const cmds = { bold: ["bold"], italic: ["italic"], underline: ["underline"], h1: ["formatBlock", "h1"], h2: ["formatBlock", "h2"],
        ul: ["insertUnorderedList"], ol: ["insertOrderedList"], quote: ["formatBlock", "blockquote"] };
      if (b.dataset.t === "save") return this.save();
      if (cmds[b.dataset.t]) document.execCommand(...cmds[b.dataset.t]);
    });
    this.addEventListener("keydown", e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); this.save(); } });
  }
  get value() { return this._built ? this.surface.innerHTML : this._value; }
  focus() { this.surface?.focus(); }
  save() {
    const ev = new CustomEvent("save", { bubbles: true, cancelable: true });
    if (this.dispatchEvent(ev)) this.dispatchEvent(new Event("change", { bubbles: true }));
  }
}
customElements.define("prose-mirror", StubProseMirror);

/* ---------- Данные ---------- */
const scene = { name: "Таверна «Пьяный грифон»", view() { toast("info", `scene.view(): ${this.name}`); } };
globalThis.fromUuid = async uuid => (uuid.startsWith("Scene.") ? scene : null);

const SAMPLE_HTML = `
<h2>Сессия 12. Дорога к Далекому Рубежу</h2>
<p>Отряд добрался до <a class="content-link" data-type="Scene" data-uuid="Scene.tavern" data-link="" draggable="true"><i class="fa-solid fa-map"></i>Таверна «Пьяный грифон»</a>. Хозяйка, <strong>Марла Ветроног</strong>, встречает героев, не поднимая глаз от кружек.</p>
<h3>Что известно игрокам</h3>
<ul><li>Караван пропал три дня назад.</li><li>В округе видели <em>огненные огни</em> над холмами.</li><li>Награда за след: <strong>200 зм</strong>.</li></ul>
<blockquote><p>«Ночью что-то шуршало в погребе, — шепчет Марла. — Я не спускалась. Не хотела знать».</p></blockquote>
<section class="secret"><p><strong>Только для мастера.</strong> Внизу сидит Гриз, сбежавший шпион культа. Спасёт себя, выдав маршрут каравана (Проницательность DC 14, чтобы заметить ложь).</p></section>
<h3>Вопросы к следующей сессии</h3>
<ol><li>Пойдут ли герои в погреб сразу?</li><li>Кто из NPC выдаст себя первым?</li></ol>`;

const storeKey = "fj-preview.page.v1";
export function makeSheet(host) {
  const saved = localStorage.getItem(storeKey);
  const page = {
    id: "page1", uuid: "JournalEntry.demo.JournalEntryPage.page1", name: "Сессия 12", type: "text",
    isOwner: isGM, text: { format: 1, content: saved ?? SAMPLE_HTML },
    async update(data) {
      this.text.content = data["text.content"];
      localStorage.setItem(storeKey, this.text.content);
      Hooks.callAll("updateJournalEntryPage", this, { text: { content: this.text.content } });
    }
  };
  const entry = { id: "demo", name: "Тест Claude (локальный предпросмотр)", pages: new Map([[page.id, page]]) };
  page.parent = entry;
  return { sheet: new JournalEntrySheet(entry, host), page, resetData() { localStorage.removeItem(storeKey); } };
}

export { SAMPLE_HTML, storeKey };
