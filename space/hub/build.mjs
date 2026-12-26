/**
 * Puts the page together on Hugging Face, in the folder dist: the bot, the original game, and what the bot has learned.
 * Hugging Face runs this whenever a file of the Space changes.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const BOT = "https://codeload.github.com/gz00001/2048-trainer/tar.gz/refs/heads/main";
const GAME = "https://codeload.github.com/gabrielecirulli/2048/tar.gz/478b6ec346e3787f589e4af751378d06ded4cbbc";
const LEARNED = "https://github.com/gz00001/2048-trainer/releases/download/network-1/2048.net";
const LEARNED_SHA256 = "b3aa1886737d4253f0d4c98e4dbc8a1d5a1e782b07fa970a231ff9956d6df143";

/** Downloads a file and returns its SHA-256. */
async function download(url, path) {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`${url}: ${answer.status}`);
  const hash = createHash("sha256");
  await pipeline(Readable.fromWeb(answer.body), async function* (parts) { for await (const part of parts) { hash.update(part); yield part; } }, createWriteStream(path));
  return hash.digest("hex");
}
const node = (...what) => execFileSync(process.execPath, what, { stdio: "inherit" });

mkdirSync("parts/bot", { recursive: true });
mkdirSync("parts/game");
const [, , learned] = await Promise.all([download(BOT, "parts/bot.tgz"), download(GAME, "parts/game.tgz"), download(LEARNED, "parts/2048.net")]);
if (learned !== LEARNED_SHA256) throw new Error("what the bot has learned arrived damaged");
for (const what of ["bot", "game"]) execFileSync("tar", ["xzf", `${what}.tgz`, "-C", what, "--strip-components=1"], { cwd: "parts", stdio: "inherit" });
node("--experimental-strip-types", "--no-warnings", "parts/bot/space/pack.ts", "parts/2048.net", "parts/small");
node("parts/bot/space/make-page.mjs", "parts/game", "parts/small", "dist");
