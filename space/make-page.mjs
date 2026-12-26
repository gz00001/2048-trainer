/**
 * Puts the page together from Gabriele Cirulli's original 2048: node make-page.mjs ORIGINAL PAGE
 *
 * The game's scripts and styles are copied as they are. Only the text around the board changes: the bar for the bot is
 * new, and the original's note that it is the official site would not be true here.
 */
import { copyFileSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [original, page] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url));
cpSync(original, page, { recursive: true, filter: (path) => !/[\\/]\.git$/.test(path) });
copyFileSync(join(here, "bot.js"), join(page, "js", "bot.js"));
copyFileSync(join(here, "bot.css"), join(page, "style", "bot.css"));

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
change('<link href="style/main.css" rel="stylesheet" type="text/css">', '<link href="style/main.css" rel="stylesheet" type="text/css">\n  <link href="style/bot.css" rel="stylesheet" type="text/css">');
change('<p class="game-intro">Join the numbers and get to the <strong>2048 tile!</strong></p>', '<p class="game-intro">A bot that taught itself is playing, and it doesn’t stop at the <strong>2048 tile.</strong></p>');
change(
  '<p class="game-explanation">',
  `<div class="bot-bar">
      <button type="button" id="bot-button">Pause the bot</button>
      <label>Speed <input type="range" id="bot-speed" min="0" max="5" step="1" value="2"><output id="bot-speed-text" for="bot-speed"></output></label>
    </div>
    <p class="bot-line" id="bot-line" aria-live="polite"></p>

    <p class="game-explanation">`,
);
change(note[0], readFileSync(join(here, "about.html"), "utf8").trim());
change('<script src="js/application.js"></script>', '<script src="js/bot.js"></script>\n  <script src="js/application.js"></script>');
writeFileSync(join(page, "index.html"), html);
