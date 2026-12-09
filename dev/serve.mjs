// Локальный dev-сервер модуля. Запуск: node dev/serve.mjs  (или npm run dev)
//   http://localhost:5174/          — локальный предпросмотр журнала (без Foundry, на заглушках)
//   http://localhost:5174/scripts/… — файлы модуля для загрузки в живой мир через import()
// Любое изменение файлов в scripts/, styles/, lang/, dev/preview/ автоматически перезагружает предпросмотр.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT) || 5174;
const types = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp"
};

/* ---------- живая перезагрузка ---------- */
const clients = new Set();
let ping = null;
for (const dir of ["scripts", "styles", "lang", "dev/preview"]) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) continue;
  fs.watch(abs, { recursive: true }, (_ev, file) => {
    clearTimeout(ping);
    ping = setTimeout(() => {
      const kind = /\.css$/i.test(file ?? "") ? "css" : "reload";
      for (const res of clients) res.write(`data: ${kind}\n\n`);
    }, 80);
  });
}

http.createServer((req, res) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Allow-Headers": "*",
    "Cache-Control": "no-store"
  };
  if (req.method === "OPTIONS") { res.writeHead(204, headers); return res.end(); }

  let rel = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (rel === "/__reload") {
    res.writeHead(200, { ...headers, "Content-Type": "text/event-stream", Connection: "keep-alive" });
    res.write("retry: 1000\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  if (rel === "/") rel = "/dev/preview/index.html";
  const file = path.join(root, rel);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, headers); return res.end("not found");
  }
  res.writeHead(200, { ...headers, "Content-Type": types[path.extname(file).toLowerCase()] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Fantasy Journal dev server`);
  console.log(`  предпросмотр:  http://localhost:${PORT}/`);
  console.log(`  в живой мир:   await import("http://localhost:${PORT}/scripts/main.js?" + Date.now())`);
});
