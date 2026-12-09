/**
 * Самопроверка допущений о внутренностях Foundry v14, на которых держится модуль.
 * Запускать в консоли вкладки мира под мастером (после обновления ядра Foundry, dnd5e или Forge):
 *   const { smoke } = await import("http://localhost:5174/dev/smoke.js?" + Date.now()); await smoke();
 * Печатает таблицу ✔/✘ и возвращает { ok, failed }. Ничего не меняет в мире (редактор создаётся во временном элементе).
 * Каждая проверка соответствует записи в docs/RESEARCH.md.
 */
export async function smoke() {
  const results = [];
  const check = (name, fn) => {
    return Promise.resolve().then(fn).then(
      r => results.push({ name, ok: r !== false && r !== undefined ? !!r : true, note: typeof r === "string" ? r : "" }),
      e => results.push({ name, ok: false, note: String(e).slice(0, 120) })
    );
  };
  const P = foundry.prosemirror;
  const S = P?.defaultSchema;

  await check("версия Foundry и системы", () => `${game.version} / ${game.system.id} ${game.system.version}`);
  await check("<prose-mirror>: create()", () => typeof customElements.get("prose-mirror")?.create === "function");
  await check("ApplicationV2.RENDER_STATES.CLOSING = -2", () => foundry.applications.api.ApplicationV2.RENDER_STATES.CLOSING === -2);
  await check("JournalEntrySheet: toggleSidebar/goToPage/sidebarExpanded", () => {
    const proto = foundry.applications.sheets.journal.JournalEntrySheet.prototype;
    return typeof proto.toggleSidebar === "function" && typeof proto.goToPage === "function" && "sidebarExpanded" in proto;
  });
  await check("DirectoryCollection._sortAlphabetical (естественная сортировка)", () => {
    let DC = game.journal.constructor;
    while (DC && DC.name !== "DirectoryCollection") DC = Object.getPrototypeOf(DC);
    return !!DC && typeof DC._sortAlphabetical === "function" && typeof game.journal.initializeTree === "function";
  });
  await check("схема: aside/section/blockquote хранят classes и _preserve", () =>
    ["aside", "section", "blockquote", "div"].every(n => S.nodes[n]?.spec.attrs?.classes && S.nodes[n].spec.attrs._preserve));
  await check("схема: узел-секрет для блока ГМ (id, classes)", () => { const n = S.nodes.secret; return !!n && "id" in n.spec.attrs && "classes" in n.spec.attrs; });
  await check("схема: таблицы (table, table_head, table_body, table_row, table_cell, table_header)", () =>
    ["table", "table_head", "table_body", "table_row", "table_cell", "table_header"].every(n => S.nodes[n]));
  await check("prosemirror: Plugin, PluginKey, TextSelection, commands.wrapIn, transform.findWrapping, input.inputRules", () =>
    ["Plugin", "PluginKey", "TextSelection"].every(k => P[k]) && typeof P.commands.wrapIn === "function"
    && typeof P.transform.findWrapping === "function" && typeof P.input.inputRules === "function" && typeof P.input.InputRule === "function");
  await check("TextEditor.implementation.enrichHTML", () => typeof foundry.applications.ux.TextEditor.implementation.enrichHTML === "function");
  await check("game.collections, fromUuidSync, game.packs", () =>
    !!game.collections.get("JournalEntry") && typeof fromUuidSync === "function" && game.packs.size >= 0);

  // Живой редактор во временном элементе: событие plugins и доступ к Decoration/DecorationSet.
  await check("событие plugins у <prose-mirror> и классы Decoration/DecorationSet у EditorView", async () => {
    const ed = customElements.get("prose-mirror").create({ name: "x", value: "<p>@UUID[Actor.x]{a}</p>", toggled: false, collaborate: false });
    let pluginsSeen = null, view = null;
    ed.addEventListener("plugins", ev => { pluginsSeen = Object.keys(ev.plugins ?? {}); ev.plugins.fjSmoke = new P.Plugin({ view(v) { view = v; return {}; } }); });
    const box = Object.assign(document.createElement("div"), { style: "position:fixed;left:-9999px;width:600px" });
    document.body.append(box); box.append(ed);
    await new Promise(r => setTimeout(r, 700));
    const Deco = view?.docView?.outerDeco?.[0]?.constructor, DecoSet = view?.docView?.innerDeco?.constructor;
    const ok = pluginsSeen?.includes("menu") && pluginsSeen.includes("keyMaps") && typeof Deco?.inline === "function" && typeof DecoSet?.create === "function";
    const hasSaveBtn = !!ed.querySelector('.menu-container button[data-action="image"]') && !!ed.querySelector('.menu-container button[data-action="save"]');
    box.remove();
    return ok && hasSaveBtn ? `plugins: ${pluginsSeen.join(",")}` : false;
  });

  // DOM списков и открытого журнала (если открыт)
  await check("список журналов: li.directory-item.entry[data-entry-id], folder-header", () => {
    const el = ui.journal?.element; if (!el) return "список журналов не отрисован (пропущено)";
    return !!el.querySelector("li.directory-item.entry[data-entry-id]") && !!el.querySelector("li.directory-item.folder[data-folder-id] > .folder-header");
  });
  await check("лист журнала (если открыт): .journal-entry-pages, article, editPage", () => {
    const sheet = [...foundry.applications.instances.values()].find(a => a.constructor.name.includes("JournalEntrySheet"));
    if (!sheet?.element) return "журнал не открыт (пропущено)";
    const el = sheet.element;
    return !!el.querySelector(".journal-entry-pages") && !!el.querySelector("article.journal-entry-page") && !!el.querySelector(".journal-page-header");
  });

  const failed = results.filter(r => !r.ok);
  console.table(results.map(r => ({ "": r.ok ? "✔" : "✘", проверка: r.name, заметка: r.note })));
  console.log(failed.length ? `✘ Не прошло проверок: ${failed.length}` : "✔ Все допущения о внутренностях Foundry подтверждены");
  return { ok: results.length - failed.length, failed };
}
