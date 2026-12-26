/** Serves the original's files, unchanged, on this computer only. */
import { readFile } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, normalize } from "node:path";

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff": "font/woff", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

export function pageOf(game: string): Server {
  return createServer((request, answer) => {
    const path = normalize(new URL(request.url ?? "/", "http://localhost").pathname);
    readFile(join(game, path.endsWith("/") || path.endsWith("\\") ? "index.html" : path), (error, data) => {
      answer.writeHead(error ? 404 : 200, { "content-type": TYPES[extname(path)] ?? "text/html" });
      answer.end(data);
    });
  });
}
