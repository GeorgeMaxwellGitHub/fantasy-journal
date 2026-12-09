// Быстрая проверка перед пушем: npm run check
// module.json валиден, все файлы на месте, lang-файлы согласованы, синтаксис JS верный.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const err = m => errors.push(m);
const read = f => fs.readFileSync(path.join(root, f), "utf8");

let mod;
try { mod = JSON.parse(read("module.json")); } catch (e) { err(`module.json: ${e.message}`); }

if (mod) {
  for (const k of ["id", "title", "version", "compatibility"]) if (!mod[k]) err(`module.json: нет поля ${k}`);
  if (mod.id !== "fantasy-journal") err(`module.json: id должен быть fantasy-journal, а не ${mod.id}`);
  for (const f of [...(mod.esmodules ?? []), ...(mod.styles ?? []), ...(mod.languages ?? []).map(l => l.path)])
    if (!fs.existsSync(path.join(root, f))) err(`module.json: файл не найден: ${f}`);
  if (!/^\d+\.\d+\.\d+$/.test(mod.version ?? "")) err(`module.json: version "${mod.version}" не вида x.y.z`);
}

// ключи FJ.* из кода должны быть в обоих языках
const keys = new Set([...read("scripts/main.js").matchAll(/\bt\("(\w+)"/g)].map(m => `FJ.${m[1]}`));
for (const lang of ["ru", "en"]) {
  let json = {};
  try { json = JSON.parse(read(`lang/${lang}.json`)); } catch (e) { err(`lang/${lang}.json: ${e.message}`); }
  for (const k of keys) if (!(k in json)) err(`lang/${lang}.json: нет ключа ${k}`);
}

// синтаксис
for (const f of ["scripts/main.js", "dev/preview/foundry-stub.js"]) {
  try { execFileSync(process.execPath, ["--check", path.join(root, f)], { stdio: "pipe" }); }
  catch (e) { err(`${f}: синтаксическая ошибка\n${e.stderr}`); }
}

if (errors.length) { console.error("✘ Проверка не пройдена:\n- " + errors.join("\n- ")); process.exit(1); }
console.log(`✔ OK: module.json, ${keys.size} ключей перевода, синтаксис JS`);
