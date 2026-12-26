/**
 * The Space: serves the page and answers the bot's moves.
 *
 *   node server.mjs --page PAGE --bot BOT --net NETWORK [--road NETWORK ...] [--keep-tables FILE] [--port 7860] [--lines 2]
 *
 * The bot (native/bot.c) is one program that all visitors share, reached over a socket in this container. A page asks
 * for up to 500 moves at a time: it sends its board and where its random numbers are, and gets the moves back, with the
 * board and the random numbers after them. The bot decides every move from the board alone.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { extname, join, normalize } from "node:path";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    page: { type: "string" },
    bot: { type: "string" },
    net: { type: "string" },
    port: { type: "string", default: "7860" },
    lines: { type: "string", default: "2" },
    tables: { type: "string", default: "3.6" },
    "keep-tables": { type: "string" },
    road: { type: "string", multiple: true, default: [] },
    socket: { type: "string", default: "/tmp/2048-bot.sock" },
  },
});
const MOST = 500; // moves in one answer
const WAITING = 300; // requests in line before new ones are turned away
const DIGITS = "0123456789abcdefgh"; // 0 is empty, 1 a 2, g a 65536
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff": "font/woff", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain" };

const queue = [];
let ready = false;

/** One line to the bot: takes a request, waits for its answer, takes the next. */
function line() {
  const socket = connect(options.socket);
  let job, got = Buffer.alloc(0);
  const next = () => {
    if (job || !(job = queue.shift())) return;
    const ask = Buffer.alloc(24);
    job.cells.copy(ask);
    ask.writeUInt32LE(job.seed, 16);
    ask.writeUInt32LE(job.count, 20);
    socket.write(ask);
  };
  socket.on("connect", next);
  socket.on("data", (data) => {
    got = Buffer.concat([got, data]);
    if (!job || got.length < 24) return;
    const count = got.readUInt32LE(20);
    if (got.length < 24 + count) return;
    job.done({ board: [...got.subarray(0, 16)].map((v) => DIGITS[v]).join(""), seed: got.readUInt32LE(16), moves: got.toString("latin1", 24, 24 + count) });
    got = Buffer.alloc(0);
    job = undefined;
    next();
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    lines.delete(next);
    job?.done(undefined);
    setTimeout(line, 1000);
  });
  lines.add(next);
}
const lines = new Set();

const more = [...(options["keep-tables"] ? ["--keep-tables", options["keep-tables"]] : []), ...options.road.flatMap((file) => ["--road", file])];
const bot = spawn(options.bot, [options.net, "--web", options.socket, "--tables", options.tables, "--threads", options.lines, ...more], { stdio: ["ignore", "pipe", "inherit"] });
bot.stdout.on("data", (data) => {
  process.stdout.write(data);
  if (!ready && String(data).includes("ready")) {
    ready = true;
    for (let i = 0; i < Number(options.lines); i++) line();
  }
});
bot.on("exit", (code) => {
  console.error(`the bot stopped (${code})`);
  process.exit(1); // the container starts over
});

function answer(response, code, body, type = "application/json") {
  response.writeHead(code, { "content-type": type, "cache-control": type === "application/json" ? "no-store" : "public, max-age=300" });
  response.end(body);
}

const server = createServer((request, response) => {
  const path = normalize(new URL(request.url ?? "/", "http://localhost").pathname).replaceAll("\\", "/");
  if (path === "/moves" && request.method === "POST") {
    let text = "";
    request.on("data", (data) => {
      text += data;
      if (text.length > 200) request.destroy();
    });
    request.on("end", () => {
      let ask;
      try {
        ask = JSON.parse(text);
      } catch {}
      const { board, seed, count } = ask ?? {};
      if (typeof board !== "string" || !/^[0-9a-h]{16}$/.test(board) || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff || !Number.isInteger(count) || count < 1 || count > MOST) return answer(response, 400, "{}");
      if (!ready || queue.length >= WAITING) return answer(response, 503, "{}");
      const job = { cells: Buffer.from([...board].map((c) => DIGITS.indexOf(c))), seed, count, done: (moves) => (moves ? answer(response, 200, JSON.stringify(moves)) : answer(response, 503, "{}")) };
      queue.push(job);
      response.on("close", () => {
        const at = queue.indexOf(job); // the visitor left before it was their turn
        if (at >= 0) queue.splice(at, 1);
      });
      for (const next of lines) next();
    });
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") return answer(response, 405, "", "text/plain");
  if (path.includes("..")) return answer(response, 404, "", "text/plain");
  readFile(join(options.page, path.endsWith("/") ? "index.html" : path), (error, data) => (error ? answer(response, 404, "not found", "text/plain") : answer(response, 200, data, TYPES[extname(path)] ?? TYPES[".html"])));
});
server.listen(Number(options.port), "0.0.0.0", () => console.log(`listening on ${options.port}`));
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    bot.removeAllListeners("exit");
    bot.kill();
    process.exit(0);
  });
