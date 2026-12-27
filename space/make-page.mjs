/**
 * Puts the page together: node space/make-page.mjs ORIGINAL NETWORK PAGE
 *
 * ORIGINAL is Gabriele Cirulli's 2048, and NETWORK the folder that pack.ts made: its network.json says which parts there
 * are, and worker.ts and the text on the page (about.html) get to know that here. The game's scripts and styles are copied
 * as they are. Only the text around the board changes: the bar for the bot is new, and the original's note that it is
 * the official site would not be true here. Everything of the bot is in the folder bot. PAGE is all there is in the Space.
 */
import { build } from "esbuild";
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [original, network, page] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url));
for (const part of ["js", "style/main.css", "style/fonts", "meta", "favicon.ico", "LICENSE.txt"]) cpSync(join(original, part), join(page, part), { recursive: true });
const parts = JSON.parse(readFileSync(join(network, "network.json"), "utf8"));
mkdirSync(join(page, "bot"), { recursive: true });
parts.forEach(({ pieces }, p) => {
  for (let i = 0; i < pieces; i++) copyFileSync(join(network, `network-${p}-${i}.bin`), join(page, "bot", `network-${p}-${i}.bin`));
});
await build({ entryPoints: ["worker.ts", "tables.ts"].map((file) => join(here, file)), outdir: join(page, "bot"), bundle: true, target: "es2022", define: { PARTS: JSON.stringify(parts) }, logLevel: "warning" });
for (const file of ["bot.js", "bot.css"]) copyFileSync(join(here, file), join(page, "bot", file));
copyFileSync(join(here, "README.md"), join(page, "README.md"));

let html = readFileSync(join(original, "index.html"), "utf8");
/** Replaces exactly one place, so a changed original can't go unnoticed. */
function change(from, to) {
  const parts = html.split(from);
  if (parts.length !== 2) throw new Error(`expected this once in index.html, found it ${parts.length - 1} times: ${from}`);
  html = parts.join(to);
}
const note = html.match(/<p>\s*<strong class="important">Note:<\/strong>[\s\S]*?<\/p>/);
if (!note) throw new Error("the original's note isn't in index.html");

change("<title>2048</title>", "<title>2048, played by a bot</title>");
change('<link href="style/main.css" rel="stylesheet" type="text/css">', '<link href="style/main.css" rel="stylesheet" type="text/css">\n  <link href="bot/bot.css" rel="stylesheet" type="text/css">');
change('<p class="game-intro">Join the numbers and get to the <strong>2048 tile!</strong></p>', '<p class="game-intro">A bot that taught itself is playing, and it doesn’t stop at the <strong>2048 tile.</strong></p>');
change(
  '<p class="game-explanation">',
  `<div class="bot-bar">
      <button type="button" id="bot-button">Pause the bot</button>
      <label>Speed <input type="range" id="bot-speed" min="0" max="7" step="1" value="2"><output id="bot-speed-text" for="bot-speed"></output></label>
      <label class="bot-switch"><input type="checkbox" id="bot-full-speed">Maximum speed</label>
      <label class="bot-switch"><input type="checkbox" id="bot-animations" checked>Animations</label>
    </div>
    <p class="bot-line" id="bot-line" aria-live="polite"></p>

    <p class="game-explanation">`,
);
// how much a visitor downloads: the first part, the rest of the way to a 32768, and what only a 65536 takes
const start = parts.slice(0, 1), last = parts.filter(({ goal }) => goal > 15), more = parts.slice(1).filter((part) => !last.includes(part));
const size = (some) => Math.round(some.reduce((sum, { bytes }) => sum + bytes, 0) / 1e6) + " MB";
const downloads = `It downloads ${size(start)} to start with, and ${size(more)} more once the tiles get large.${last.length ? ` If it makes a 32768, that takes another ${size(last)}.` : ""}`;
const about = readFileSync(join(here, "about.html"), "utf8").trim().split("DOWNLOADS");
if (about.length !== 2) throw new Error("about.html should say DOWNLOADS once");
change(note[0], about.join(downloads));
change('<script src="js/application.js"></script>', '<script src="bot/bot.js"></script>\n  <script src="js/application.js"></script>');
writeFileSync(join(page, "index.html"), html);
