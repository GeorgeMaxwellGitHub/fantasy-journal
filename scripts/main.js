/**
 * Fantasy Journal: удобные журналы для Foundry VTT v14 (dnd5e).
 * Меняет только интерфейс и редактирование; формат данных страниц не меняется (обычный HTML в text.content).
 *
 * Разделы файла:
 *   ссылки @UUID плашками · @-вставка документов · блоки (врезка, блок для ГМ) · markdown и меню «/» ·
 *   правка на месте (черновик, внешние правки) · оглавление справа · значки доступа ·
 *   естественная сортировка · подключение к листу и инициализация.
 * Всё, что зависит от внутренностей v14, описано в docs/RESEARCH.md. Статусы: docs/ROADMAP.md.
 */

const MOD = "fantasy-journal";
const DRAFT_PREFIX = `${MOD}.draft.`;
const DRAFT_INTERVAL_MS = 3000;

// Горячая перезагрузка в dev: снять хуки предыдущей версии.
globalThis.__fjDispose?.();
const disposers = [];
globalThis.__fjDispose = () => { disposers.splice(0).forEach(fn => fn()); };

const t = (key, data) => data ? game.i18n.format(`FJ.${key}`, data) : game.i18n.localize(`FJ.${key}`);

/* ---------- Состояние правки: одна страница в одном листе журнала ---------- */
// sheet -> { pageId, editor, article, timer, lastDraft, baseContent }
const sessions = new WeakMap();

function draftKey(page) { return DRAFT_PREFIX + page.uuid; }

async function confirmDialog(title, content, yes, no) {
  return foundry.applications.api.DialogV2.confirm({
    window: { title }, content: `<p>${content}</p>`,
    yes: { label: yes }, no: { label: no }, rejectClose: false
  });
}

/* ---------- Ссылки @UUID[...]{...} как «таблетки» в редакторе ---------- */
// ВНУТРЕННОСТИ v14 (описано в docs/RESEARCH.md): плагины подключаются событием `plugins` у <prose-mirror>
// (event.plugins), а Decoration/DecorationSet Foundry не экспортирует: берём их классы у живого EditorView.
// Документ не меняется: это только декорации, в странице остаётся обычный текст @UUID[...]{...}.
const UUID_RE = /@UUID\[([^\]\s]+)\](?:\{([^}]*)\})?/g;

// Тип документа по UUID: «Actor.xxx» это Actor, «Compendium.dnd5e.spells.Item.xxx» это Item.
function uuidDocType(uuid) {
  const p = uuid.split(".");
  return p[0] === "Compendium" ? (p[3] ?? "Compendium") : p[0];
}

function uuidLabel(uuid, label) {
  if (label) return label;
  try { return fromUuidSync(uuid)?.name ?? uuid; } catch { return uuid; }
}

function uuidLinksPlugin() {
  const { Plugin, PluginKey, TextSelection } = foundry.prosemirror;
  const key = new PluginKey("fj-uuid-links");
  let Deco = null, DecoSet = null, pressedUuid = null;

  function build(state) {
    const ranges = [], decos = [];
    const sel = state.selection;
    state.doc.descendants((node, pos) => {
      if (!node.isText) return;
      for (const m of node.text.matchAll(UUID_RE)) {
        const from = pos + m.index, to = from + m[0].length;
        ranges.push({ from, to, uuid: m[1] });
        // Курсор строго внутри ссылки: показать сырой текст, чтобы его можно было править.
        if (sel.empty && sel.from > from && sel.from < to) continue;
        decos.push(Deco?.inline(from, to, {
          class: "fj-uuid", title: m[1],
          "data-label": uuidLabel(m[1], m[2]), "data-doctype": uuidDocType(m[1]), "data-uuid": m[1]
        }));
      }
    });
    return { ranges, set: Deco ? DecoSet.create(state.doc, decos.filter(Boolean)) : null };
  }

  const del = (view, r) => { view.dispatch(view.state.tr.delete(r.from, r.to).scrollIntoView()); return true; };
  const go = (view, p) => {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, p)).scrollIntoView());
    return true;
  };

  return new Plugin({
    key,
    state: {
      init: (_cfg, state) => build(state),
      apply: (tr, old, _o, state) => (tr.docChanged || tr.selectionSet || tr.getMeta(key)) ? build(state) : old
    },
    props: {
      decorations: state => key.getState(state)?.set ?? null,
      // Снаружи ссылка ведёт себя как один символ. Через handleDOMEvents, а не handleKeyDown: стрелки раньше нас
      // перехватывает другой плагин Foundry (возвращает true), и наш handleKeyDown до них не доходит.
      handleDOMEvents: {
        // Клик работает как в режиме чтения: плашка открывает документ (карта через диалог), обычная ссылка идёт в новую вкладку.
        // Для плашек нельзя ждать `click`: на mousedown ProseMirror ставит курсор и перерисовывает декорации, плашка в DOM
        // заменяется, и `click` приходит уже не на неё. Поэтому запоминаем плашку на pointerdown (к mousedown её уже нет) и открываем на mouseup.
        pointerdown(view, ev) {                      // именно pointerdown: к mousedown плашка в DOM уже заменена
          pressedUuid = ev.button === 0 ? (ev.target?.closest?.(".fj-uuid")?.dataset.uuid ?? null) : null;
          return false;
        },
        mouseup(view, ev) {
          const uuid = ev.target?.closest?.(".fj-uuid")?.dataset.uuid;
          const open = ev.button === 0 && uuid && uuid === pressedUuid && view.state.selection.empty;   // не мешать выделению мышью
          pressedUuid = null;
          if (!open) return false;
          ev.preventDefault();
          openDoc(uuid);
          return true;
        },
        click(view, ev) {
          if (ev.button !== 0 || !view.state.selection.empty) return false;
          const a = ev.target?.closest?.("a[href]");
          if (a && !a.classList.contains("content-link")) { ev.preventDefault(); window.open(a.href, "_blank", "noopener"); return true; }
          return false;
        },
        keydown(view, ev) {
          if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return false;
          const sel = view.state.selection, R = key.getState(view.state)?.ranges;
          if (!sel.empty || !R?.length) return false;
          const p = sel.from;
          let r = null, act = null;
          switch (ev.key) {
            case "ArrowRight": r = R.find(x => x.from === p); act = () => go(view, r.to); break;
            case "ArrowLeft":  r = R.find(x => x.to === p);   act = () => go(view, r.from); break;
            case "Backspace":  r = R.find(x => x.to === p);   act = () => del(view, r); break;
            case "Delete":     r = R.find(x => x.from === p); act = () => del(view, r); break;
          }
          if (!r) return false;
          ev.preventDefault();
          return act();
        }
      }
    },
    view(view) {
      // Классы берём у уже созданного редактора, затем просим перерисовать декорации.
      Deco = view.docView?.outerDeco?.[0]?.constructor ?? null;
      DecoSet = view.docView?.innerDeco?.constructor ?? null;
      if (Deco && DecoSet) view.dispatch(view.state.tr.setMeta(key, "init"));
      return {};
    }
  });
}

/* ---------- F7: @-вставка документов ---------- */
// Набор «@» в редакторе открывает поиск документов. Выбор вставляет текст @UUID[...]{Название}:
// обычный формат Foundry (плашкой он выглядит благодаря uuidLinksPlugin). Права: показываем то, что пользователь видит.
//   @текст          поиск по всем типам мира, результаты группами по типам (по 5 в группе)
//   @сцена текст    только карты; так же @а актёры, @п предметы, @ж журналы, @стр страницы журналов
//   @комп текст     компендиумы: индексы паков подгружаются по одному в фоне (разом они подвешивают вкладку)
const MENTION_ICONS = { Actor: "fa-user", Scene: "fa-map", Item: "fa-suitcase", JournalEntry: "fa-book-open", JournalEntryPage: "fa-file-lines", Compendium: "fa-box-archive", Recent: "fa-clock-rotate-left" };
const MENTION_GROUPS = ["Actor", "Scene", "Item", "JournalEntry", "JournalEntryPage", "Compendium"];
const MENTION_ALIASES = {
  Actor: ["а", "a", "актер", "актёр", "актеры", "актёры", "персонаж", "персонажи", "нпс", "npc", "actor"],
  Scene: ["с", "s", "сцена", "сцены", "карта", "карты", "scene", "map"],
  Item: ["п", "i", "предмет", "предметы", "item"],
  JournalEntry: ["ж", "j", "журнал", "журналы", "journal"],
  JournalEntryPage: ["стр", "страница", "страницы", "page"],
  Compendium: ["к", "комп", "компендиум", "компендиумы", "pack", "comp"]
};
const MENTION_RECENT_KEY = `${MOD}.recent`;
const MENTION_PER_GROUP = 5, MENTION_PER_GROUP_FILTERED = 12;

function mentionRecent() { try { return JSON.parse(localStorage.getItem(MENTION_RECENT_KEY)) ?? []; } catch { return []; } }
function mentionRemember(uuid) {
  const list = [uuid, ...mentionRecent().filter(u => u !== uuid)].slice(0, 8);
  try { localStorage.setItem(MENTION_RECENT_KEY, JSON.stringify(list)); } catch { /* квота */ }
}

function canSee(doc) { return doc.testUserPermission?.(game.user, "LIMITED") ?? true; }
function mentionEntry(doc) {
  const page = doc.documentName === "JournalEntryPage";
  return { uuid: doc.uuid, name: doc.name, type: doc.documentName, group: doc.documentName, sub: page ? doc.parent?.name : "" };
}

// «сцена таверна» → { type: "Scene", text: "таверна" }; без слова-фильтра (или без пробела после него) type = null.
function parseMention(query) {
  const m = /^(\S+)\s+([\s\S]*)$/.exec(query);
  if (m) {
    const word = m[1].toLowerCase();
    for (const [type, list] of Object.entries(MENTION_ALIASES)) if (list.includes(word)) return { type, text: m[2] };
  }
  return { type: null, text: query };
}

/* Компендиумы. Индекс каждого пака грузится отдельно и по очереди, с передышкой для интерфейса: параллельная загрузка
   всех паков разом подвесила вкладку на десятки секунд. Результат кэшируется на сессию. */
const packIndex = { entries: [], loaded: 0, total: 0, running: null, onProgress: null };
function loadPackIndexes() {
  if (packIndex.running) return packIndex.running;
  const packs = game.packs.contents.filter(p => ["Actor", "Item", "Scene", "JournalEntry"].includes(p.documentName) && p.visible);
  packIndex.total = packs.length;
  packIndex.running = (async () => {
    for (const p of packs) {
      try {
        const idx = await p.getIndex();
        for (const e of idx.contents) if (e.uuid && e.name) packIndex.entries.push({ uuid: e.uuid, name: e.name, lc: e.name.toLowerCase(), type: p.documentName, group: "Compendium", sub: p.title });
      } catch { /* повреждённый пак пропускаем */ }
      packIndex.loaded++;
      packIndex.onProgress?.();
      await new Promise(r => setTimeout(r, 0));
    }
  })();
  return packIndex.running;
}

function mentionRank(list, q, limit) {
  const scored = [];
  for (const e of list) {
    const i = (e.lc ?? (e.name ?? "").toLowerCase()).indexOf(q);
    if (i >= 0) scored.push({ e, score: (i === 0 ? 0 : 1) + (e.name?.length ?? 0) / 1000 });
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, limit).map(x => x.e);
}

function mentionSearch(query) {
  const { type, text } = parseMention(query);
  const q = text.trim().toLowerCase();

  if (type === "Compendium") {
    loadPackIndexes();
    return q ? mentionRank(packIndex.entries, q, MENTION_PER_GROUP_FILTERED * 2) : [];
  }
  if (!q && !type) {                                         // без запроса: недавние
    return mentionRecent().map(u => { try { return fromUuidSync(u); } catch { return null; } })
      .filter(d => d && canSee(d)).map(d => ({ ...mentionEntry(d), group: "Recent" }));
  }

  const bySource = {
    Actor: () => game.actors.contents, Scene: () => game.scenes.contents, Item: () => game.items.contents,
    JournalEntry: () => game.journal.contents,
    JournalEntryPage: () => game.journal.contents.filter(canSee).flatMap(j => j.pages.contents.filter(p => j.pages.size > 1 || p.name !== j.name))
  };
  const limit = type ? MENTION_PER_GROUP_FILTERED : MENTION_PER_GROUP;
  const out = [];
  for (const g of (type ? [type] : MENTION_GROUPS.filter(x => x !== "Compendium"))) {
    const docs = bySource[g]().filter(canSee);
    const ranked = q ? mentionRank(docs, q, limit) : docs.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")).slice(0, limit);
    out.push(...ranked.map(d => (d.documentName ? mentionEntry(d) : d)));
  }
  return out;
}

function mentionPlugin() {
  const { Plugin, PluginKey } = foundry.prosemirror;
  const key = new PluginKey("fj-mention");
  let popup = null, items = [], active = 0, trig = null, dismissedAt = -1, lastView = null;

  // Есть ли сейчас «@запрос» перед курсором (после пробела или в начале строки; не внутри @UUID[...]).
  // В запросе допустимы пробелы («@сцена таверна»); если ничего не находится, выпадашка закрывается (см. refresh).
  function findTrigger(state) {
    const sel = state.selection;
    if (!sel.empty || !sel.$from.parent.isTextblock) return null;
    const before = sel.$from.parent.textBetween(0, sel.$from.parentOffset, null, "\ufffc");
    const m = /(?:^|\s)@([^@\[\]{}]{0,40})$/.exec(before);
    if (!m || /^UUID/i.test(m[1])) return null;
    return { query: m[1], from: sel.from - m[1].length - 1, to: sel.from };
  }

  function close() { popup?.remove(); popup = null; items = []; }

  function insert(view, entry) {
    if (!trig) return;
    const name = entry.name.replace(/[\]}]/g, "");
    mentionRemember(entry.uuid);
    const tr = trig; close();
    view.dispatch(view.state.tr.insertText(`@UUID[${entry.uuid}]{${name}} `, tr.from, tr.to).scrollIntoView());
    view.focus();
  }

  const esc = s => foundry.utils.escapeHTML?.(s) ?? s;
  const groupLabel = g => g === "Recent" ? t("MentionRecent") : t(`MentionG_${g}`);

  function render(view) {
    if (!popup) {
      popup = document.createElement("div");
      popup.className = "fj-popup";
      // mousedown не должен уводить фокус из редактора
      popup.addEventListener("mousedown", ev => ev.preventDefault());
      popup.addEventListener("click", ev => {
        const li = ev.target.closest("li[data-i]");
        if (li) insert(view, items[Number(li.dataset.i)]);
      });
      document.body.append(popup);
    }
    const { type, text } = parseMention(trig.query);
    const rows = [];
    if (type === "Compendium" && packIndex.loaded < packIndex.total) rows.push(`<li class="head loading">${t("MentionLoading", { done: packIndex.loaded, total: packIndex.total })}</li>`);
    let prev = null;
    items.forEach((e, i) => {
      if (e.group !== prev) { rows.push(`<li class="head">${groupLabel(e.group)}</li>`); prev = e.group; }
      rows.push(`<li data-i="${i}" class="${i === active ? "active" : ""}">
        <i class="fa-solid ${MENTION_ICONS[e.type] ?? "fa-link"}"></i>
        <span class="n">${esc(e.name)}</span>
        <span class="t">${e.sub ? `${esc(e.sub)} · ` : ""}${game.i18n.localize(`DOCUMENT.${e.type}`)}</span></li>`);
    });
    if (!items.length) rows.push(`<li class="none">${text.trim() || type ? t("MentionNone") : t("MentionStart")}</li>`);
    if (!trig.query.trim() || !items.length) rows.push(`<li class="hint">${t("MentionHints")}</li>`);
    popup.innerHTML = `<ul>${rows.join("")}</ul>`;

    // Позиция: под курсором, а если не помещается, то над ним.
    const c = view.coordsAtPos(trig.to);
    popup.style.left = `${Math.max(8, Math.min(c.left, window.innerWidth - popup.offsetWidth - 8))}px`;
    const h = popup.offsetHeight;
    popup.style.top = `${c.bottom + 6 + h > window.innerHeight ? Math.max(8, c.top - h - 6) : c.bottom + 6}px`;
    popup.querySelector("li.active")?.scrollIntoView({ block: "nearest" });
  }

  function refresh(view) {
    lastView = view;
    const next = findTrigger(view.state);
    if (!next || next.from === dismissedAt) { if (!next) dismissedAt = -1; close(); trig = null; return; }
    const queryChanged = !trig || trig.query !== next.query || trig.from !== next.from;
    trig = next;
    if (queryChanged) { items = mentionSearch(next.query); active = 0; }
    // «@» посреди обычного текста без совпадений не должна висеть: закрываем, если запрос уже не короткий и ничего нет
    if (!items.length && next.query.trim().length > 2 && parseMention(next.query).type !== "Compendium") { close(); return; }
    render(view);
  }

  // Прогресс загрузки компендиумов: обновляем список, пока выпадашка открыта на «@комп …» (не чаще раза в кадр).
  let queued = false;
  const onProgress = () => {
    if (queued) return; queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (!popup || !trig || !lastView || parseMention(trig.query).type !== "Compendium") return;
      items = mentionSearch(trig.query); active = Math.min(active, Math.max(items.length - 1, 0));
      render(lastView);
    });
  };

  return new Plugin({
    key,
    props: {
      // До остальных обработчиков: когда выпадашка открыта, она забирает стрелки, Enter, Tab и Esc.
      handleDOMEvents: {
        keydown(view, ev) {
          if (!popup) return false;
          if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
          switch (ev.key) {
            case "ArrowDown": active = items.length ? (active + 1) % items.length : 0; render(view); break;
            case "ArrowUp":   active = items.length ? (active - 1 + items.length) % items.length : 0; render(view); break;
            case "Enter": case "Tab":
              if (!items.length) return false;
              insert(view, items[active]); break;
            case "Escape": dismissedAt = trig?.from ?? -1; close(); trig = null; break;
            default: return false;
          }
          ev.preventDefault(); ev.stopPropagation();
          return true;
        },
        blur() { close(); trig = null; return false; }
      }
    },
    view() {
      packIndex.onProgress = onProgress;
      return { update: v => refresh(v), destroy: () => { close(); trig = null; if (packIndex.onProgress === onProgress) packIndex.onProgress = null; } };
    }
  });
}

/* ---------- Открытие документа по ссылке (одинаково в режиме чтения и правки) ---------- */
async function confirmViewScene(scene) {
  const ok = await confirmDialog(t("ViewSceneTitle"), t("ViewSceneBody", { name: scene.name }), t("Open"), t("Cancel"));
  if (ok) scene.view();
}

async function openDoc(uuid) {
  let doc = null;
  try { doc = await fromUuid(uuid); } catch { /* битая ссылка */ }
  if (!doc) { ui.notifications.warn(t("LinkMissing", { uuid })); return; }
  if (doc.documentName === "Scene") { if (game.user.isGM) confirmViewScene(doc); return; }   // F9: карта только через диалог
  if (doc.documentName === "JournalEntryPage") return doc.parent.sheet.render({ force: true, pageId: doc.id });
  return doc.sheet?.render({ force: true });
}

/* ---------- F5/F6: блоки (врезка для зачитывания, блок «только для ГМ») ---------- */
// Хранятся как обычный HTML, без нашего модуля читаются как есть:
//   врезка:   <aside class="fj-readaloud">…</aside>
//   блок ГМ:  <section id="secret-…" class="secret">…</section>  (штатный секрет Foundry: игроки его не видят)
const BLOCKS = {
  read: {
    is: n => n.type.name === "aside" && /(^|\s)fj-readaloud(\s|$)/.test(n.attrs.classes ?? ""),
    wrap: S => [S.nodes.aside, { classes: "fj-readaloud" }]
  },
  gm: {
    is: n => n.type.name === "secret",
    wrap: S => [S.nodes.secret, { id: `secret-${foundry.utils.randomID()}` }]
  }
};

// Глубина ближайшего блока этого вида вокруг курсора (0, если курсор не внутри такого блока).
function enclosingBlock(state, kind) {
  const $f = state.selection.$from;
  for (let d = $f.depth; d > 0; d--) if (BLOCKS[kind].is($f.node(d))) return d;
  return 0;
}

// Повторное нажатие снимает блок целиком (содержимое остаётся), иначе оборачивает выделенные абзацы.
function toggleBlock(s, kind) {
  const view = s.view;
  if (!view) return;
  const d = enclosingBlock(view.state, kind);
  if (d) {
    const $f = view.state.selection.$from;
    view.dispatch(view.state.tr.replaceWith($f.before(d), $f.after(d), $f.node(d).content).scrollIntoView());
  } else {
    const { commands, transform, defaultSchema } = foundry.prosemirror;
    const [type, attrs] = BLOCKS[kind].wrap(defaultSchema);
    if (!commands.wrapIn(type, attrs)(view.state, view.dispatch)) {
      // Обернуть сам абзац нельзя (например, первый абзац пункта списка): оборачиваем весь верхний блок целиком.
      const { doc, selection: { $from } } = view.state;
      const range = $from.depth ? doc.resolve($from.before(1)).blockRange(doc.resolve($from.after(1))) : null;
      const wrapping = range && transform.findWrapping(range, type, attrs);
      if (wrapping) view.dispatch(view.state.tr.wrap(range, wrapping).scrollIntoView());
    }
  }
  view.focus();
}

function syncBlockButtons(s) {
  if (!s.view) return;
  for (const b of s.bar.querySelectorAll(".fj-block")) b.classList.toggle("active", !!enclosingBlock(s.view.state, b.dataset.block));
}

// Плагин нужен, чтобы получить EditorView и подсвечивать кнопки по положению курсора.
function blocksPlugin(s) {
  const { Plugin } = foundry.prosemirror;
  return new Plugin({
    view(view) {
      s.view = view;
      syncBlockButtons(s);
      return { update: () => syncBlockButtons(s), destroy: () => { if (s.view === view) s.view = null; } };
    }
  });
}

/* ---------- F4: markdown-сокращения ---------- */
// Блочные (# , ## , - , 1. , > , --- , ```) в редакторе Foundry уже есть. Недостающее: инлайновые.
//   **жирный** или __жирный__ · *курсив* или _курсив_ · `код` · ~~зачёркнутый~~
// Backspace сразу после замены возвращает сырой текст (штатный undoInputRule).
function markdownInlinePlugin() {
  const { input, defaultSchema: S } = foundry.prosemirror;
  const { InputRule, inputRules } = input;
  // группа 1: символ перед открывающим маркером (его не трогаем), группа 2: текст внутри
  const rule = (re, mark) => new InputRule(re, (state, match, start, end) => {
    const from = start + match[1].length;
    const type = S.marks[mark];
    return state.tr.delete(from, end).insert(from, state.schema.text(match[2], [type.create()])).removeStoredMark(type);
  });
  const inner = c => `([^${c}\\s](?:[^${c}]*[^${c}\\s])?)`;
  return inputRules({ rules: [
    rule(new RegExp(`(^|[^*])\\*\\*${inner("*")}\\*\\*$`), "strong"),
    rule(new RegExp(`(^|[^_])__${inner("_")}__$`), "strong"),
    rule(new RegExp(`(^|[^*\\w])\\*${inner("*")}\\*$`), "em"),
    rule(new RegExp(`(^|[^_\\w])_${inner("_")}_$`), "em"),
    rule(/(^|[^`])`([^`]+)`$/, "code"),
    rule(new RegExp(`(^|[^~])~~${inner("~")}~~$`), "strikethrough")
  ] });
}

/* ---------- F3: меню «/» ---------- */
// «/» в начале строки или после пробела открывает список блоков; набор после «/» фильтрует, Enter/Tab применяет.
// Команда сначала стирает «/запрос», потом превращает текущий абзац (или оборачивает его).
const SLASH_COMMANDS = [
  { id: "text",  icon: "fa-paragraph",  hint: "",    words: "text paragraph абзац текст обычный",
    run: v => slashSetBlock(v, "paragraph") },
  { id: "h1",    icon: "fa-heading",    hint: "#",   words: "h1 heading заголовок 1",
    run: v => slashSetBlock(v, "heading", { level: 1 }) },
  { id: "h2",    icon: "fa-heading",    hint: "##",  words: "h2 heading заголовок 2",
    run: v => slashSetBlock(v, "heading", { level: 2 }) },
  { id: "h3",    icon: "fa-heading",    hint: "###", words: "h3 heading заголовок 3",
    run: v => slashSetBlock(v, "heading", { level: 3 }) },
  { id: "ul",    icon: "fa-list-ul",    hint: "-",   words: "ul bullet list список маркированный",
    run: v => slashWrap(v, "bullet_list") },
  { id: "ol",    icon: "fa-list-ol",    hint: "1.",  words: "ol number list список нумерованный",
    run: v => slashWrap(v, "ordered_list") },
  { id: "quote", icon: "fa-quote-left", hint: ">",   words: "quote blockquote цитата",
    run: v => slashWrap(v, "blockquote") },
  { id: "hr",    icon: "fa-minus",      hint: "---", words: "hr divider line разделитель линия",
    run: v => slashDivider(v) },
  { id: "code",  icon: "fa-code",       hint: "```", words: "code блок код",
    run: v => slashSetBlock(v, "code_block") },
  { id: "table", icon: "fa-table",      hint: "",    words: "table таблица",
    run: v => slashTable(v) },
  { id: "image", icon: "fa-image",      hint: "",    words: "image picture photo картинка изображение фото",
    run: v => slashImage(v) },
  { id: "read",  icon: "fa-scroll",     hint: "",    words: "read aloud boxed врезка зачитывание",
    run: (v, s) => toggleBlock(s, "read") },
  { id: "gm",    icon: "fa-eye-slash",  hint: "",    words: "gm secret мастер гм секрет скрытый", gmOnly: true,
    run: (v, s) => toggleBlock(s, "gm") },
  { id: "link",  icon: "fa-at",         hint: "@",   words: "link mention document ссылка документ персонаж карта",
    run: v => v.dispatch(v.state.tr.insertText("@")) }          // дальше подхватывает @-вставка
];

// Разделитель заменяет пустой абзац; после него нужен абзац для продолжения (иначе выделен сам разделитель, и набор его затирает).
function slashDivider(view) {
  const { defaultSchema: S, TextSelection } = foundry.prosemirror;
  let tr = view.state.tr.replaceSelectionWith(S.nodes.horizontal_rule.create());
  const after = tr.selection.to;
  tr = tr.insert(after, S.nodes.paragraph.create());
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView());
}

// Таблица 3×3: шапка и две строки. Заменяет пустой абзац, после неё добавляем абзац, иначе за таблицей не продолжить писать.
function slashTable(view) {
  const { defaultSchema: S, TextSelection } = foundry.prosemirror;
  const cell = type => S.nodes[type].createAndFill();
  const row = (type, n) => S.nodes.table_row.create(null, Array.from({ length: n }, () => cell(type)));
  const table = S.nodes.table.create(null, [
    S.nodes.table_head.create(null, [row("table_header", 3)]),
    S.nodes.table_body.create(null, [row("table_cell", 3), row("table_cell", 3)])
  ]);
  const $f = view.state.selection.$from;
  const pos = $f.before($f.depth);
  let tr = view.state.tr.replaceSelectionWith(table);
  const after = pos + table.nodeSize;
  if (after <= tr.doc.content.size && !tr.doc.resolve(after).nodeAfter) tr = tr.insert(after, S.nodes.paragraph.create());
  view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos + 1, tr.doc.content.size)))).scrollIntoView());
}

// Картинка: нажимаем родную кнопку «Вставить изображение» тулбара (выбор файла и вставку делает сам Foundry).
function slashImage(view) {
  view.dom.closest("prose-mirror")?.querySelector('.menu-container button[data-action="image"]')?.click();
}

function slashSetBlock(view, type, attrs) {
  const { from } = view.state.selection;
  view.dispatch(view.state.tr.setBlockType(from, from, foundry.prosemirror.defaultSchema.nodes[type], attrs).scrollIntoView());
}
function slashWrap(view, type) {
  foundry.prosemirror.commands.wrapIn(foundry.prosemirror.defaultSchema.nodes[type])(view.state, view.dispatch);
}

function slashPlugin(s) {
  const { Plugin } = foundry.prosemirror;
  let popup = null, items = [], active = 0, trig = null, dismissedAt = -1;

  function findTrigger(state) {
    const sel = state.selection;
    if (!sel.empty || !sel.$from.parent.isTextblock || sel.$from.parent.type.name === "code_block") return null;
    const before = sel.$from.parent.textBetween(0, sel.$from.parentOffset, null, "\ufffc");
    const m = /(?:^|\s)\/([^\s/]{0,20})$/.exec(before);
    return m ? { query: m[1], from: sel.from - m[1].length - 1, to: sel.from } : null;
  }
  const close = () => { popup?.remove(); popup = null; items = []; };

  function filter(query) {
    const q = query.trim().toLowerCase();
    return SLASH_COMMANDS.filter(c => (!c.gmOnly || game.user.isGM) &&
      (!q || t(`Slash_${c.id}`).toLowerCase().includes(q) || c.words.includes(q)));
  }

  function run(view, cmd) {
    const tr = trig; close();
    view.dispatch(view.state.tr.delete(tr.from, tr.to));
    cmd.run(view, s);
    view.focus();
  }

  function render(view) {
    if (!popup) {
      popup = document.createElement("div");
      popup.className = "fj-popup fj-slash";
      popup.addEventListener("mousedown", ev => ev.preventDefault());
      popup.addEventListener("click", ev => { const li = ev.target.closest("li[data-i]"); if (li) run(view, items[Number(li.dataset.i)]); });
      document.body.append(popup);
    }
    popup.innerHTML = items.length
      ? `<ul>${items.map((c, i) => `<li data-i="${i}" class="${i === active ? "active" : ""}"><i class="fa-solid ${c.icon}"></i><span class="n">${t(`Slash_${c.id}`)}</span><span class="t mono">${c.hint}</span></li>`).join("")}</ul>`
      : `<ul><li class="none">${t("SlashNone")}</li></ul>`;
    const c = view.coordsAtPos(trig.to);
    popup.style.left = `${Math.max(8, Math.min(c.left, window.innerWidth - popup.offsetWidth - 8))}px`;
    const h = popup.offsetHeight;
    popup.style.top = `${c.bottom + 6 + h > window.innerHeight ? Math.max(8, c.top - h - 6) : c.bottom + 6}px`;
    popup.querySelector("li.active")?.scrollIntoView({ block: "nearest" });
  }

  function refresh(view) {
    const next = findTrigger(view.state);
    if (!next || next.from === dismissedAt) { if (!next) dismissedAt = -1; close(); trig = null; return; }
    const changed = !trig || trig.query !== next.query || trig.from !== next.from;
    trig = next;
    if (changed) { items = filter(next.query); active = 0; }
    if (!items.length && next.query.length > 2) { close(); return; }   // долгий «/что-то» без совпадений: это просто текст
    render(view);
  }

  return new Plugin({
    props: {
      handleDOMEvents: {
        keydown(view, ev) {
          if (!popup || ev.ctrlKey || ev.metaKey || ev.altKey) return false;
          switch (ev.key) {
            case "ArrowDown": active = items.length ? (active + 1) % items.length : 0; render(view); break;
            case "ArrowUp":   active = items.length ? (active - 1 + items.length) % items.length : 0; render(view); break;
            case "Enter": case "Tab": if (!items.length) return false; run(view, items[active]); break;
            case "Escape": dismissedAt = trig?.from ?? -1; close(); trig = null; break;
            default: return false;
          }
          ev.preventDefault(); ev.stopPropagation();
          return true;
        },
        blur() { close(); trig = null; return false; }
      }
    },
    view() { return { update: v => refresh(v), destroy: () => { close(); trig = null; } }; }
  });
}

/* ---------- F1: правка на месте ---------- */
const CLOSING = () => foundry.applications.api.ApplicationV2.RENDER_STATES.CLOSING;

// Текущий текст редактора. Убранный из DOM редактор уже не отдаёт актуальное значение (он пересоздаётся
// из исходного), поэтому для него берём последнее запомненное.
function stopSession(s) { s.obs?.disconnect(); s.ro?.disconnect(); clearInterval(s.timer); }

function curValue(s) { return s.editor.isConnected ? s.editor.value : s.latest; }

// Редактор Foundry пересоздаётся при каждом возвращении в DOM (перерисовка листа), теряя несохранённое.
// Поэтому на каждую перерисовку делаем новый редактор с запомненным текстом.
function buildEditor(sheet, page, value, s) {
  s.obs?.disconnect();
  const editor = customElements.get("prose-mirror").create({
    name: "text.content", value, toggled: false, collaborate: false, documentUUID: page.uuid
  });
  // Плагины редактора подключаются до его сборки (событие приходит из _configurePlugins).
  editor.addEventListener("plugins", ev => { try { ev.plugins.fjUuidLinks = uuidLinksPlugin(); ev.plugins.fjMention = mentionPlugin(); ev.plugins.fjBlocks = blocksPlugin(s); ev.plugins.fjMdInline = markdownInlinePlugin(); ev.plugins.fjSlash = slashPlugin(s); } catch (e) { console.warn(`${MOD} | uuid plugin`, e); } });
  s.editor = editor;
  s.latest = value;
  s.ready = false;
  setTimeout(() => {                                       // первичная сборка DOM не считается правкой:
    if (s.editor !== editor || !editor.isConnected) return;
    s.ready = true;
    if (!s.touched) s.clean = editor.value;                 // «чистое» значение в нормализованном самим редактором виде
  }, 400);

  // Родной save (Ctrl+S, дискета в тулбаре) перехватываем и сохраняем сами. Foundry шлёт `save` ещё и
  // убираемому редактору (закрытие окна, любая перерисовка листа, например после внешнего обновления
  // страницы): это не команда пользователя, молча перезаписывать страницу нельзя. Настоящее сохранение
  // идёт от подключённого редактора.
  editor.addEventListener("save", ev => {
    ev.preventDefault(); ev.stopPropagation();
    if (!editor.isConnected || sheet.state === CLOSING()) { saveDraftNow(sheet); return; }
    finishEdit(sheet, true);
  });

  const touch = () => { s.touched = true; };
  editor.addEventListener("beforeinput", touch, true);
  editor.addEventListener("paste", touch, true);
  editor.addEventListener("drop", touch, true);

  let queued = false;
  s.obs = new MutationObserver(records => {
    // только изменения самого текста: меню, выпадашки и атрибуты фокуса правкой не считаются
    const inPM = n => (n.nodeType === 1 ? n : n.parentElement)?.closest(".ProseMirror");
    const inText = records.some(r => inPM(r.target));
    if (!inText || queued || !editor.isConnected) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (!editor.isConnected || s.editor !== editor) return;
      s.latest = editor.value;
      if (s.ready && s.clean !== undefined && s.latest !== s.clean) s.touched = true;   // правка через тулбар и прочие не-клавишные способы
    });
  });
  s.obs.observe(editor, { subtree: true, childList: true, characterData: true });
  return editor;
}

async function startEdit(sheet, article) {
  if (sessions.has(sheet)) return;                        // v0.1: одна страница за раз
  const page = sheet.entry.pages.get(article.dataset.pageId);
  if (!page || page.type !== "text" || page.text.format !== CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML) return false;
  if (!page.isOwner) return false;
  const section = article.querySelector(".journal-page-content");
  if (!section) return false;

  // F8: предложить восстановить черновик
  let value = page.text.content ?? "";
  let restored = false;
  const raw = localStorage.getItem(draftKey(page));
  if (raw) {
    try {
      const draft = JSON.parse(raw);
      if (draft.value !== value) {
        const time = new Date(draft.ts).toLocaleString(game.i18n.lang);
        if (await confirmDialog(t("RestoreTitle"), t("RestoreBody", { time }), t("Restore"), t("Ignore"))) { value = draft.value; restored = true; }
        else localStorage.removeItem(draftKey(page));
      }
    } catch { localStorage.removeItem(draftKey(page)); }
  }

  const bar = document.createElement("div");
  bar.className = "fj-editbar";
  const blockBtn = (kind, icon) => `<button type="button" class="fj-block" data-block="${kind}" title="${t(kind === "read" ? "BlockReadTip" : "BlockGmTip")}"><i class="fa-solid ${icon}"></i><span>${t(kind === "read" ? "BlockRead" : "BlockGm")}</span></button>`;
  bar.innerHTML = `<span class="fj-status">${t("Editing")}</span>
    <span class="fj-blocks">${blockBtn("read", "fa-scroll")}${game.user.isGM ? blockBtn("gm", "fa-eye-slash") : ""}</span>
    <span class="fj-bar-tocslot"></span>
    <button type="button" class="fj-cancel">${t("Cancel")}</button>
    <button type="button" class="fj-save">${t("Save")}</button>`;
  bar.querySelector(".fj-bar-tocslot").replaceWith(tocButton(sheet));
  bar.querySelector(".fj-save").addEventListener("click", () => finishEdit(sheet, true));
  bar.querySelector(".fj-cancel").addEventListener("click", () => finishEdit(sheet, false));

  // touched: пользователь что-то менял (или восстановлен черновик). Сравнивать HTML нельзя: редактор нормализует разметку.
  const s = { pageId: page.id, bar, article, baseContent: page.text.content ?? "", lastDraft: value, touched: restored };
  for (const b of bar.querySelectorAll(".fj-block")) {
    b.addEventListener("mousedown", ev => ev.preventDefault());   // не уводить фокус из редактора
    b.addEventListener("click", () => toggleBlock(s, b.dataset.block));
  }
  const editor = buildEditor(sheet, page, value, s);

  article.classList.add("fj-editing");
  section.replaceChildren(bar, editor);

  // Тулбар редактора прилипает под панелью правки: сообщаем CSS высоту панели (она растёт с плашкой конфликта).
  s.ro = new ResizeObserver(() => bar.closest("article")?.style.setProperty("--fj-bar-h", `${bar.offsetHeight}px`));
  s.ro.observe(bar);

  // F8: черновик каждые 3 с, пока есть изменения
  s.timer = setInterval(() => {
    if (!s.touched) return;
    const v = curValue(s);
    if (v !== s.lastDraft) {
      s.lastDraft = v;
      try { localStorage.setItem(draftKey(page), JSON.stringify({ ts: Date.now(), value: v })); } catch { /* квота */ }
    }
  }, DRAFT_INTERVAL_MS);
  sessions.set(sheet, s);
  queueMicrotask(() => editor.focus?.());
  return true;
}

async function finishEdit(sheet, save) {
  const s = sessions.get(sheet);
  if (!s) return;
  const page = sheet.entry.pages.get(s.pageId);

  if (!save && s.touched && !(await confirmDialog(t("DiscardTitle"), t("DiscardBody"), t("DiscardYes"), t("DiscardNo")))) return;

  if (save && page) {
    // Страницу изменили снаружи (MCP, другой ГМ) во время правки: не затирать молча, спросить.
    if ((page.text.content ?? "") !== s.baseContent && s.touched &&
        !(await confirmDialog(t("OverwriteTitle"), t("OverwriteBody"), t("Overwrite"), t("Back")))) return;
    s.saving = true;                                        // собственное обновление не считать внешним
    await page.update({ "text.content": curValue(s) });
    ui.notifications.info(t("Saved"));
  }

  stopSession(s);
  if (page) localStorage.removeItem(draftKey(page));
  sessions.delete(sheet);
  sheet.render();                                         // вернуть режим просмотра
}

/* ---------- Внешнее обновление страницы во время правки ---------- */
// Перезапустить правку с актуальной версией страницы (локальные изменения отбрасываются).
async function reloadEdit(sheet) {
  const s = sessions.get(sheet);
  if (!s) return;
  stopSession(s);
  sessions.delete(sheet);
  const page = sheet.entry.pages.get(s.pageId);
  if (page) localStorage.removeItem(draftKey(page));
  await sheet.render();
  const article = sheet.element?.querySelector(`article[data-page-id="${s.pageId}"]`);
  if (article) await startEdit(sheet, article);
}

function showConflictBanner(sheet, s) {
  if (s.bar.querySelector(".fj-conflict")) return;
  const box = document.createElement("div");
  box.className = "fj-conflict";
  box.innerHTML = `<span>${t("ExternalBanner")}</span><button type="button" class="fj-take">${t("TakeNew")}</button>`;
  box.querySelector(".fj-take").addEventListener("click", async () => {
    if (await confirmDialog(t("TakeNewTitle"), t("TakeNewBody"), t("TakeNew"), t("Back"))) reloadEdit(sheet);
  });
  s.bar.append(box);
}

function onExternalUpdate(sheet, s) {
  if (!s.touched) {                                         // своих правок нет: тихо подтянуть новую версию
    ui.notifications.info(t("ExternalReloaded"));
    reloadEdit(sheet);
  } else showConflictBanner(sheet, s);                      // есть правки: предупредить, решение за пользователем
}

function saveDraftNow(sheet) {
  const s = sessions.get(sheet);
  if (!s || !s.touched) return;
  const page = sheet.entry.pages.get(s.pageId);
  const v = curValue(s);
  if (page) {
    try { localStorage.setItem(draftKey(page), JSON.stringify({ ts: Date.now(), value: v })); s.lastDraft = v; } catch { /* квота */ }
  }
}

function abandonEdit(sheet) {
  const s = sessions.get(sheet);
  if (!s) return;
  stopSession(s);
  sessions.delete(sheet);
}

/* ---------- Оглавление справа (как в Confluence) ---------- */
// Выпадающий список по кнопке «≡»: страницы журнала и заголовки текущей страницы; клик прокручивает к заголовку.
// Левая панель Foundry по умолчанию сворачивается (её можно развернуть родной кнопкой).
const TOC_BTN = `<i class="fa-solid fa-list-ul"></i>`;
let tocPanel = null, tocCleanup = null;

function articlesOf(sheet) { return [...sheet.element.querySelectorAll(".journal-entry-pages article.journal-entry-page")]; }

function tocRoot(article) {
  return article.classList.contains("fj-editing") ? article.querySelector(".ProseMirror") : article.querySelector(".journal-page-content");
}

function collectToc(sheet) {
  return articlesOf(sheet).map((article, ai) => ({
    ai, pageId: article.dataset.pageId,
    name: article.querySelector(".journal-page-header h1")?.textContent.trim() ?? "",
    heads: [...(tocRoot(article)?.querySelectorAll("h1, h2, h3, h4, h5, h6") ?? [])]
      .map((el, hi) => ({ hi, level: Number(el.tagName[1]), text: el.textContent.trim() })).filter(h => h.text)
  }));
}

function closeToc() { tocCleanup?.(); tocCleanup = null; tocPanel?.remove(); tocPanel = null; }

function toggleToc(sheet, anchor) {
  if (tocPanel) { closeToc(); return; }
  const esc = s => foundry.utils.escapeHTML?.(s) ?? s;
  const pages = sheet.entry.pages.contents.slice().sort((a, b) => a.sort - b.sort)
    .filter(p => p.testUserPermission?.(game.user, "OBSERVER") ?? true);
  const current = sheet.pageId ?? articlesOf(sheet)[0]?.dataset.pageId;
  const toc = collectToc(sheet);
  const heads = toc.flatMap(g => g.heads.map(h => ({ ...h, ai: g.ai })));
  const minLevel = Math.min(...heads.map(h => h.level), 6);

  tocPanel = document.createElement("div");
  tocPanel.className = "fj-toc";
  tocPanel.innerHTML = `
    ${pages.length > 1 ? `<div class="fj-toc-head">${t("TocPages")}</div>
      <ul>${pages.map(p => `<li data-page="${p.id}" class="${p.id === current ? "active" : ""}"><i class="fa-solid fa-file-lines"></i><span>${esc(p.name)}</span></li>`).join("")}</ul>` : ""}
    <div class="fj-toc-head">${t("TocHeadings")}</div>
    <ul>${heads.length
      ? heads.map(h => `<li data-ai="${h.ai}" data-hi="${h.hi}" style="padding-left:${10 + (h.level - minLevel) * 16}px"><span>${esc(h.text)}</span></li>`).join("")
      : `<li class="none">${t("TocEmpty")}</li>`}</ul>`;
  document.body.append(tocPanel);

  const r = anchor.getBoundingClientRect();
  tocPanel.style.top = `${r.bottom + 6}px`;
  tocPanel.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  tocPanel.style.maxHeight = `${Math.max(160, window.innerHeight - r.bottom - 24)}px`;

  tocPanel.addEventListener("click", ev => {
    const li = ev.target.closest("li");
    if (!li || li.classList.contains("none")) return;
    if (li.dataset.page) sheet.goToPage(li.dataset.page);
    else {                                                   // заново собираем: DOM мог перерисоваться
      const el = tocRoot(articlesOf(sheet)[Number(li.dataset.ai)])?.querySelectorAll("h1, h2, h3, h4, h5, h6");
      const target = [...(el ?? [])].filter(h => h.textContent.trim())[Number(li.dataset.hi)];
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    closeToc();
  });
  // Подсветка текущего заголовка: последний, чей верх уже выше линии под прилипающей шапкой. Обновляется при прокрутке.
  const scroller = sheet.element.querySelector(".journal-entry-pages");
  const headEls = () => articlesOf(sheet).flatMap(a => [...(tocRoot(a)?.querySelectorAll("h1, h2, h3, h4, h5, h6") ?? [])].filter(h => h.textContent.trim()));
  const updateCurrent = () => {
    if (!tocPanel || !scroller) return;
    const arts = articlesOf(sheet);
    const editing = arts.some(a => a.classList.contains("fj-editing"));
    const barH = parseFloat(getComputedStyle(arts[0]).getPropertyValue("--fj-bar-h")) || 0;
    const line = scroller.getBoundingClientRect().top + (editing ? barH + 70 : 24);
    let cur = -1;
    headEls().forEach((el, i) => { if (el.getBoundingClientRect().top <= line) cur = i; });
    const lis = [...tocPanel.querySelectorAll("li[data-hi]")];
    lis.forEach((li, i) => li.classList.toggle("current", i === cur));
    const li = lis[cur];
    if (li) {                                                // держим текущий пункт в видимой части самого списка
      const top = li.offsetTop, bottom = top + li.offsetHeight;
      if (top < tocPanel.scrollTop) tocPanel.scrollTop = top - 8;
      else if (bottom > tocPanel.scrollTop + tocPanel.clientHeight) tocPanel.scrollTop = bottom - tocPanel.clientHeight + 8;
    }
  };
  updateCurrent();
  let spyQueued = false;
  const onScroll = () => { if (spyQueued) return; spyQueued = true; requestAnimationFrame(() => { spyQueued = false; updateCurrent(); }); };
  scroller?.addEventListener("scroll", onScroll, { passive: true });
  // Закрытие: клик мимо, Esc.
  const onDown = ev => { if (!tocPanel?.contains(ev.target) && !anchor.contains(ev.target)) closeToc(); };
  const onKey = ev => { if (ev.key === "Escape") { ev.stopPropagation(); closeToc(); } };
  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("keydown", onKey, true);
  tocCleanup = () => { document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("keydown", onKey, true); scroller?.removeEventListener("scroll", onScroll); };
}

function tocButton(sheet) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "fj-toc-btn"; b.title = t("TocTitle"); b.innerHTML = TOC_BTN;
  b.addEventListener("click", ev => { ev.preventDefault(); ev.stopPropagation(); toggleToc(sheet, b); });
  return b;
}

const sidebarInit = new WeakSet();
function decorateToc(sheet, element) {
  // Кнопка в шапке первой страницы (режим чтения); в режиме правки она живёт в панели правки.
  const header = element.querySelector(".journal-entry-pages article.journal-entry-page .journal-page-header");
  if (header && !header.querySelector(".fj-header-tools")) {
    const tools = document.createElement("div");
    tools.className = "fj-header-tools";
    if (game.user.isGM) tools.append(accessButton(sheet));
    tools.append(tocButton(sheet));
    header.append(tools);
  }
  // Левую панель сворачиваем один раз при первом показе листа.
  if (!sidebarInit.has(sheet)) {
    sidebarInit.add(sheet);
    setTimeout(() => { try { if (sheet.rendered && sheet.sidebarExpanded) sheet.toggleSidebar(); } catch { /* штатный механизм недоступен */ } }, 80);
  }
}

/* ---------- Этап 7: кто что видит ---------- */
// Уровень доступа живёт на журнале (ownership: {default, <userId>: 0..3}), страницы по умолчанию его наследуют.
// Показываем только мастеру: значки в списке журналов и в окне журнала, по клику панель «Доступ» с быстрой выдачей.
const ACC_LEVELS = [0, 1, 2, 3];
let accPanel = null, accDoc = null, accCleanup = null;

const accPlayers = () => game.users.contents.filter(u => !u.isGM);
// Списки боковой панели, для которых показываем доступ. Подписи уровней разные: у журналов «читает/редактирует»,
// у актёров, предметов и сцен стандартные «наблюдатель/владелец».
const ACC_DIRS = { JournalEntry: () => ui.journal, Actor: () => ui.actors, Item: () => ui.items, Scene: () => ui.scenes };
const accCollection = docName => game.collections.get(docName);
const lvlName = (l, docName = "JournalEntry") => t(docName === "JournalEntry" || docName === "JournalEntryPage" ? `Lvl${l}` : `LvlD${l}`);
const escHtml = s => foundry.utils.escapeHTML?.(String(s ?? "")) ?? String(s ?? "");
const dotHTML = (u, l, extra = "", docName = "JournalEntry") => `<b class="fj-dot lv${l} ${extra}" style="--c:${u.color}" title="${escHtml(u.name)}: ${lvlName(l, docName)}">${escHtml((u.name?.trim()[0] ?? "?").toUpperCase())}</b>`;

function accessInfo(doc) {
  const rows = accPlayers().map(u => ({ u, l: doc.getUserLevel(u) }));
  const same = new Set(rows.map(r => r.l)).size <= 1;
  const level = rows[0]?.l ?? 0;
  return { rows, level, kind: same ? (level === 0 ? "none" : "all") : "some" };
}

// Страницы журнала со своим доступом (не «как у журнала»). Записи самого мастера не считаем: они есть почти у всех страниц.
function pageOverrides(doc) {
  if (!doc.pages) return [];
  return doc.pages.contents.filter(p => {
    const o = p.ownership ?? {};
    return o.default !== undefined && o.default !== -1 || Object.keys(o).some(k => k !== "default" && !game.users.get(k)?.isGM);
  });
}

// Компактный значок доступа: замок (никто), «все» (одинаково у всех), либо кружки игроков (+ метка, если есть особые страницы).
function accessChipsHTML(doc, compact = false) {
  const n = pageOverrides(doc).length;
  const mark = n ? `<i class="fj-acc-mark fa-solid fa-file-circle-exclamation" title="${t("AccPagesMark", { n })}"></i>` : "";
  return accessChipsCore(doc, compact) + mark;
}

function accessChipsCore(doc, compact) {
  const { rows, kind, level } = accessInfo(doc);
  if (kind === "none") return `<span class="fj-acc-pill none" title="${t("AccNoneTip")}"><i class="fa-solid fa-lock"></i>${compact ? "" : `<span>${t("AccNone")}</span>`}</span>`;
  if (kind === "all") return `<span class="fj-acc-pill all" title="${t("AccAllTip", { level: lvlName(level, doc.documentName) })}"><i class="fa-solid fa-users"></i>${compact ? "" : `<span>${t("AccAll")} · ${lvlName(level, doc.documentName)}</span>`}</span>`;
  // Уровни различаются. «Фон» это самый частый уровень среди игроков (при равенстве меньший), отдельно показываем
  // тех, у кого уровень другой: владельца персонажа, исключённого игрока, единственного, кто видит журнал.
  const counts = new Map();
  for (const r of rows) counts.set(r.l, (counts.get(r.l) ?? 0) + 1);
  const base = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0])[0][0];
  const odd = rows.filter(r => r.l !== base), max = compact ? 4 : 6;
  const dots = odd.slice(0, max).map(r => dotHTML(r.u, r.l, r.l === 0 ? "off" : "", doc.documentName)).join("")
    + (odd.length > max ? `<b class="fj-dot more">+${odd.length - max}</b>` : "");
  if (base > 0) {                                           // у остальных игроков есть доступ
    const rest = t("AccRest", { level: lvlName(base, doc.documentName) });
    return `<span class="fj-acc-pill some rest" title="${rest}"><i class="fa-solid fa-users"></i>${compact ? "" : `<span>${rest}</span>`}${dots}</span>`;
  }
  return `<span class="fj-acc-pill some">${dots}</span>`;
}

function closeAccess() { accCleanup?.(); accCleanup = null; accPanel?.remove(); accPanel = null; accDoc = null; }

function accessPanelHTML(doc) {
  const opts = (current, withInherit) => [
    ...(withInherit ? [`<option value="inherit" ${current === "inherit" ? "selected" : ""}>${t("AccInherit")}</option>`] : []),
    ...ACC_LEVELS.map(l => `<option value="${l}" ${String(current) === String(l) ? "selected" : ""}>${lvlName(l, doc.documentName)}</option>`)
  ].join("");
  const own = doc.ownership ?? {};
  return `<div class="fj-acc-title">${t("AccTitle")}: <b>${escHtml(doc.name)}</b></div>
    <div class="fj-acc-row all"><span class="n"><i class="fa-solid fa-users"></i> ${t("AccAll")}</span>
      <select data-k="default">${opts(own.default ?? 0, false)}</select></div>
    ${accPlayers().map(u => `<div class="fj-acc-row"><span class="n">${dotHTML(u, doc.getUserLevel(u), "", doc.documentName)}<span>${escHtml(u.name)}${u.character ? `<small>${escHtml(u.character.name)}</small>` : ""}</span></span>
      <select data-k="${u.id}">${opts(own[u.id] === undefined ? "inherit" : own[u.id], true)}</select></div>`).join("")}
    ${accessPagesHTML(doc)}`;
}

// Раздел «Страницы»: уровень по умолчанию для каждой страницы («как у журнала» или свой). Показываем, когда страниц несколько или есть особые.
function accessPagesHTML(doc) {
  if (!doc.pages) return "";                                // страницы есть только у журналов
  const pages = doc.pages.contents.slice().sort((a, b) => a.sort - b.sort);
  if (pages.length < 2 && !pageOverrides(doc).length) return "";
  const custom = new Set(pageOverrides(doc).map(p => p.id));
  const opts = cur => [`<option value="-1" ${cur === -1 ? "selected" : ""}>${t("AccPageInherit")}</option>`,
    ...ACC_LEVELS.map(l => `<option value="${l}" ${cur === l ? "selected" : ""}>${lvlName(l)}</option>`)].join("");
  return `<div class="fj-acc-sub">${t("AccPages")}</div>
    ${pages.map(p => `<div class="fj-acc-row page ${custom.has(p.id) ? "custom" : ""}"><span class="n"><i class="fa-solid fa-file-lines"></i><span>${escHtml(p.name)}</span></span>
      <select data-p="${p.id}">${opts(p.ownership?.default ?? -1)}</select></div>`).join("")}`;
}

async function accessWrite(doc, key, value) {
  if (key === "default") return doc.update({ "ownership.default": Number(value) });
  if (value === "inherit") {            // убрать личную запись: «-=» для ownership не срабатывает, заменяем объект целиком
    const own = { ...doc.ownership };
    delete own[key];
    return doc.update({ ownership: own }, { diff: false, recursive: false });
  }
  return doc.update({ [`ownership.${key}`]: Number(value) });
}

function openAccessPanel(doc, anchor) {
  if (accPanel && accDoc === doc) { closeAccess(); return; }
  closeAccess();
  accDoc = doc;
  accPanel = document.createElement("div");
  accPanel.className = "fj-acc-panel";
  accPanel.innerHTML = accessPanelHTML(doc);
  document.body.append(accPanel);
  const r = anchor.getBoundingClientRect();
  accPanel.style.top = `${Math.min(r.bottom + 6, window.innerHeight - accPanel.offsetHeight - 8)}px`;
  accPanel.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - accPanel.offsetWidth - 8))}px`;
  accPanel.addEventListener("change", ev => {
    const sel = ev.target.closest("select[data-k], select[data-p]");
    if (!sel) return;
    if (sel.dataset.p) doc.pages.get(sel.dataset.p)?.update({ "ownership.default": Number(sel.value) });
    else accessWrite(doc, sel.dataset.k, sel.value);
  });
  const onDown = ev => { if (!accPanel?.contains(ev.target) && !anchor.contains(ev.target)) closeAccess(); };
  const onKey = ev => { if (ev.key === "Escape") { ev.stopPropagation(); closeAccess(); } };
  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("keydown", onKey, true);
  accCleanup = () => { document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("keydown", onKey, true); };
}

/* Значки в списке журналов (боковая панель). Список подгружает папки лениво, поэтому следим за изменениями DOM. */
const dirDocName = new WeakMap();
function decorateDirectory(root) {
  if (!game.user.isGM || !root) return;
  decorateFolders(root);
  for (const li of root.querySelectorAll("li.directory-item.entry[data-entry-id]")) {
    const coll = accCollection(dirDocName.get(root));
    const doc = coll?.get(li.dataset.entryId);
    if (!doc) continue;
    let chip = li.querySelector(":scope > .fj-acc");
    if (!chip) {
      chip = document.createElement("span");
      chip.className = "fj-acc";
      chip.addEventListener("click", ev => { ev.preventDefault(); ev.stopPropagation(); openAccessPanel(coll.get(li.dataset.entryId), chip); });
      li.append(chip);
    }
    const html = accessChipsHTML(doc, true);
    if (chip.dataset.sig !== html) { chip.innerHTML = html; chip.dataset.sig = html; }
  }
}

// Сводка по папке (включая вложенные): сколько журналов открыто всем, выборочно и только мастеру.
function folderStats(folder) {
  const docs = [...folder.contents, ...folder.getSubfolders(true).flatMap(f => f.contents)];
  const st = { all: 0, some: 0, none: 0 };
  for (const d of docs) st[accessInfo(d).kind]++;
  return st;
}

function decorateFolders(root) {
  for (const li of root.querySelectorAll("li.directory-item.folder[data-folder-id]")) {
    const folder = game.folders.get(li.dataset.folderId);
    const head = li.querySelector(":scope > .folder-header");
    if (!folder || !head) continue;
    const st = folderStats(folder), total = st.all + st.some + st.none;
    let chip = head.querySelector(":scope > .fj-acc-fold");
    if (!total) { chip?.remove(); continue; }
    if (!chip) {
      chip = document.createElement("span");
      chip.className = "fj-acc-fold";
      head.querySelector(".folder-name")?.after(chip);
    }
    const html = `${st.all ? `<span class="all"><i class="fa-solid fa-users"></i>${st.all}</span>` : ""}${st.some ? `<span class="some"><i class="fa-solid fa-user-check"></i>${st.some}</span>` : ""}${st.none ? `<span class="none"><i class="fa-solid fa-lock"></i>${st.none}</span>` : ""}`;
    chip.title = t("AccFoldTip", st);
    if (chip.dataset.sig !== html) { chip.innerHTML = html; chip.dataset.sig = html; }
  }
}

const dirObservers = new WeakMap();
function watchDirectory(root, docName) {
  if (!root) return;
  dirDocName.set(root, docName);
  if (dirObservers.has(root)) return;
  let queued = false;
  const obs = new MutationObserver(() => {
    if (queued) return; queued = true;
    requestAnimationFrame(() => { queued = false; decorateDirectory(root); });
  });
  obs.observe(root, { childList: true, subtree: true });
  dirObservers.set(root, obs);
  disposers.push(() => { obs.disconnect(); dirObservers.delete(root); });
}

/* Значок в окне журнала (рядом с оглавлением). */
function accessButton(sheet) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "fj-acc-btn"; b.title = t("AccOpen");
  b.innerHTML = accessChipsHTML(sheet.entry);
  b.addEventListener("click", ev => { ev.preventDefault(); ev.stopPropagation(); openAccessPanel(sheet.entry, b); });
  return b;
}

// Один раз после смены прав: обновить значки, окна и открытую панель.
function refreshAccess(doc) {
  const dirEl = ACC_DIRS[doc.documentName]?.()?.element;
  const li = dirEl?.querySelector(`li.directory-item.entry[data-entry-id="${doc.id}"] > .fj-acc`);
  if (li) { li.innerHTML = accessChipsHTML(doc, true); delete li.dataset.sig; }
  if (dirEl) decorateFolders(dirEl);
  for (const app of foundry.applications.instances.values()) {
    if (app.entry === doc && app.element) { const b = app.element.querySelector(".fj-acc-btn"); if (b) b.innerHTML = accessChipsHTML(doc); }
  }
  if (accPanel && accDoc === doc) {
    const top = accPanel.scrollTop; accPanel.innerHTML = accessPanelHTML(doc); accPanel.scrollTop = top;
  }
}

/* ---------- Естественная сортировка в боковой панели ---------- */
// Foundry сортирует «по алфавиту» через DirectoryCollection._sortAlphabetical (localeCompare без учёта чисел):
// «Акт 1, Акт 10, Акт 11, Акт 2». Подменяем сравнение на числовое: «Акт 1, Акт 2, … Акт 10, Акт 11».
// Это внутренность v14 (см. docs/RESEARCH.md); затрагивает все списки боковой панели (журналы, актёры, предметы, сцены).
function patchNaturalSort() {
  let DC = game.journal?.constructor;
  while (DC && DC.name !== "DirectoryCollection") DC = Object.getPrototypeOf(DC);
  if (!DC || typeof DC._sortAlphabetical !== "function") return;
  const original = globalThis.__fjOrigSortAlphabetical ??= DC._sortAlphabetical;   // не затирать оригинал при горячей перезагрузке
  const collator = new Intl.Collator(game.i18n.lang, { numeric: true });
  DC._sortAlphabetical = (a, b) => collator.compare(a.name ?? "", b.name ?? "");
  rebuildDirectories();
  disposers.push(() => { DC._sortAlphabetical = original; rebuildDirectories(); });
}

function rebuildDirectories() {
  for (const coll of game.collections) if (typeof coll.initializeTree === "function") coll.initializeTree();
  for (const app of foundry.applications.instances.values()) if (app.constructor.name.endsWith("Directory") && app.rendered) app.render();
}

/* ---------- Подключение к листу журнала ---------- */
function attach(sheet, element) {
  if (element.dataset.fjAttached) return;
  element.dataset.fjAttached = "1";

  // Capture: перехват раньше, чем сработает родной обработчик действий.
  const onClick = async ev => {
    // F1: «Изменить страницу»
    const editBtn = ev.target.closest('[data-action="editPage"]');
    if (editBtn && element.contains(editBtn)) {
      const article = editBtn.closest("article[data-page-id]");
      const page = article && sheet.entry.pages.get(article.dataset.pageId);
      if (page?.type === "text" && page.text.format === CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML) {
        ev.preventDefault(); ev.stopImmediatePropagation();
        startEdit(sheet, article);
      }
      return;                                             // остальные типы: родное поведение
    }

    // F9: ссылка на сцену (только GM, только в режиме просмотра, не на редакторе)
    const link = ev.target.closest('a.content-link[data-type="Scene"]');
    if (link && game.user.isGM && !link.closest("prose-mirror")) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      const scene = await fromUuid(link.dataset.uuid);
      if (scene) confirmViewScene(scene);
    }
  };
  element.addEventListener("click", onClick, true);
  // Горячая перезагрузка в dev: снять слушатель старой версии, иначе он перехватывает клики вместо новой.
  disposers.push(() => { element.removeEventListener("click", onClick, true); delete element.dataset.fjAttached; });
}

function onRender(sheet, element) {
  attach(sheet, element);
  decorateToc(sheet, element);
  // Перерисовка листа во время правки (например, страницу обновили снаружи): вернуть панель и редактор,
  // причём редактор новый, с запомненным текстом (старый при возврате в DOM теряет несохранённое).
  const s = sessions.get(sheet);
  if (!s) return;
  const article = element.querySelector(`article[data-page-id="${s.pageId}"]`);
  const section = article?.querySelector(".journal-page-content");
  if (section && !section.contains(s.editor)) {
    const page = sheet.entry.pages.get(s.pageId);
    const editor = buildEditor(sheet, page, curValue(s), s);
    article.classList.add("fj-editing");
    section.replaceChildren(s.bar, editor);
  }
}

/* ---------- Инициализация ---------- */
function setup() {
  try { patchNaturalSort(); } catch (e) { console.warn(`${MOD} | natural sort`, e); }
  // Подписи для CSS (метки внутри блоков в режиме правки): глобально, чтобы переживать перерисовку листа.
  const root = document.documentElement.style;
  root.setProperty("--fj-read-label", JSON.stringify(t("ReadLabel")));
  root.setProperty("--fj-gm-label", JSON.stringify(t("GmLabel")));
  disposers.push(() => { root.removeProperty("--fj-read-label"); root.removeProperty("--fj-gm-label"); closeToc(); document.querySelectorAll(".fj-toc-btn").forEach(b => b.remove()); });

  const id = Hooks.on("renderJournalEntrySheet", (sheet, element) => onRender(sheet, element));
  for (const [docName, hookTail] of [["JournalEntry", "JournalEntry"], ["Actor", "Actor"], ["Item", "Item"], ["Scene", "Scene"]]) {
    const dirId = Hooks.on(`render${hookTail}Directory`, (_app, element) => { const root = element?.jquery ? element[0] : element; watchDirectory(root, docName); decorateDirectory(root); });
    disposers.push(() => Hooks.off(`render${hookTail}Directory`, dirId));
    const ownId = Hooks.on(`update${hookTail}`, (doc, changes) => { if (foundry.utils.hasProperty(changes, "ownership")) refreshAccess(doc); });
    disposers.push(() => Hooks.off(`update${hookTail}`, ownId));
  }
  const pgId = Hooks.on("updateJournalEntryPage", (page, changes) => { if (foundry.utils.hasProperty(changes, "ownership") && page.parent) refreshAccess(page.parent); });
  disposers.push(() => Hooks.off("updateJournalEntryPage", pgId));
  const usrId = Hooks.on("updateUser", () => { for (const [docName, tab] of Object.entries(ACC_DIRS)) { const el = tab()?.element; if (el) decorateDirectory(el); } });
  disposers.push(() => Hooks.off("updateUser", usrId));
  disposers.push(() => Hooks.off("renderJournalEntrySheet", id));

  const updId = Hooks.on("updateJournalEntryPage", (page, changes) => {
    if (!foundry.utils.hasProperty(changes, "text.content")) return;
    for (const app of foundry.applications.instances.values()) {
      const s = sessions.get(app);
      if (s && !s.saving && s.pageId === page.id && app.entry === page.parent) onExternalUpdate(app, s);
    }
  });
  disposers.push(() => Hooks.off("updateJournalEntryPage", updId));

  // Окно закрыли во время правки: дописать черновик, остановить таймер и забыть сессию.
  // При следующем открытии лист покажет обычный просмотр, а правка предложит восстановить черновик.
  const closeId = Hooks.on("closeJournalEntrySheet", sheet => { closeToc(); closeAccess(); abandonEdit(sheet); });
  disposers.push(() => Hooks.off("closeJournalEntrySheet", closeId));

  // Dev: если модуль подгружен динамически, добавить CSS вручную.
  if (!document.querySelector(`link[href*="${MOD}"]`) && import.meta.url.startsWith("http://localhost")) {
    const link = Object.assign(document.createElement("link"), {
      rel: "stylesheet", href: new URL("../styles/fantasy-journal.css", import.meta.url).href
    });
    document.head.append(link);
    disposers.push(() => link.remove());
  }

  for (const [docName, tab] of Object.entries(ACC_DIRS)) { const el = tab()?.element; if (el) { watchDirectory(el, docName); decorateDirectory(el); } }
  disposers.push(() => { closeAccess(); document.querySelectorAll(".fj-acc, .fj-acc-fold, .fj-header-tools").forEach(e => e.remove()); });

  // Переотрисовать уже открытые журналы
  for (const app of foundry.applications.instances.values()) {
    if (app instanceof foundry.applications.sheets.journal.JournalEntrySheet && app.rendered) onRender(app, app.element);
  }
  console.log(`${MOD} | loaded`);
}

if (globalThis.game?.ready) setup();
else Hooks.once("ready", setup);
