/**
 * Runs the bot beside the page, so that the game stays smooth: the page sends a board, and this answers with a move.
 *
 * It loads each part of what the bot has learned when the tiles get that large. On a computer the page also sends it an
 * endgame table, once tables.ts has worked it out.
 */
import { Table } from "./endgame.ts";
import type { Part } from "./network.ts";
import { Player, largest } from "./player.ts";
import { FIRST, Road, roadOf } from "./road.ts";

/** What the page sends: the board as 16 digits, 0 for empty, 1 for a 2, g for a 65536. Or a table. */
type Question = { board: string } | { T: number; places: Uint32Array };
/** What it gets back: a move, or how the loading goes. */
type Answer = { board: string; move: number } | { loading: number } | { trouble: "network" | "browser" };

/** network.json: make-page.mjs puts it here. The sets that the bot always plays with come first, then the roads. */
declare const PARTS: Part[];
const SETS = PARTS.filter((part) => !part.goal).length;

const beside = (file: string) => new URL(file, self.location.href);
const tell = postMessage as (answer: Answer) => void;

const player = new Player();
let loading: Promise<void> | undefined, waiting = false;
const failed: number[] = []; // when a part couldn't be loaded
const zipped: Blob[] = []; // roads that have been downloaded

/** Can this part be loaded now? After a failure not for a minute, or every move would try again. */
const loadable = (p: number): boolean => p >= 0 && !(Date.now() - failed[p]! < 60_000);
const missing = (p: number): boolean => loadable(p) && !player.roads[PARTS[p]!.goal!];
const roadTo = (goal: number): number => PARTS.findIndex((part) => part.goal === goal);
const starts: number[] = [], seen = new Uint8Array(16); // how long the chain has to be on each road, by its goal

/** The part that is still missing for a board, or for those that the next two moves can lead to. -1 if there is none. */
function needed(board: Uint8Array): number {
  const top = largest(board), sets = player.network.sets;
  if (sets < (top < 10 ? 1 : top < 11 ? 2 : SETS)) return sets;
  const there = (goal: number) => (player.roads[goal] || loadable(roadTo(goal)) ? (starts[goal] ?? FIRST) : undefined);
  const road = roadTo(roadOf(board, there, seen));
  return missing(road) ? road : -1;
}
/**
 * The part to load while it plays on, or -1. Most games never need the road to a 65536, so that one waits for a 32768. Then
 * it is only downloaded, because the shorter ones still have a lot to do, and there isn't room for all of them.
 */
function ahead(board: Uint8Array): number {
  const top = largest(board), sets = player.network.sets, longest = roadTo(16);
  if (sets < SETS) return top >= [0, 8, 9][sets]! && missing(sets) ? sets : -1;
  if (top >= 15) return loadable(longest) && !zipped[longest] ? longest : -1;
  return top < 12 ? -1 : ([14, 15].map(roadTo).find(missing) ?? -1);
}

/** Downloads a part, or waits for the one that is on its way. Without `unpack` it can't play with it yet. */
const load = (p: number, unpack = true): Promise<void> =>
  (loading ??= get(p, unpack)
    .catch((error) => {
      failed[p] = Date.now();
      throw error;
    })
    .finally(() => (loading = undefined)));

async function get(p: number, unpack: boolean): Promise<void> {
  const { goal } = PARTS[p]!, packed = zipped[p] ?? (await download(p));
  if (goal) {
    zipped[p] = packed;
    if (!unpack) return;
    // The road to a 65536 takes 300 MB, as much as the two shorter ones together. So it is either that one or those, but
    // what has been downloaded stays.
    for (const other in player.roads) if (goal > 15 || +other > 15) delete player.roads[other];
  }
  const data = await new Response(packed.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  if (goal) starts[goal] = (player.roads[goal] = new Road(data)).from;
  else player.network.add(data);
}

async function download(p: number): Promise<Blob> {
  const answers = await Promise.all(Array.from({ length: PARTS[p]!.pieces }, (_, i) => fetch(beside(`network-${p}-${i}.bin`))));
  let size = 0, got = 0;
  for (const answer of answers) {
    if (!answer.ok) throw new Error(`the server answered ${answer.status}`);
    size += Number(answer.headers.get("content-length"));
  }
  const pieces = answers.map(async (answer) => {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    for (const reader = answer.body!.getReader(); ; ) {
      const { value } = await reader.read();
      if (!value) return parts;
      parts.push(value);
      got += value.length;
      if (waiting) tell({ loading: size ? Math.min(got / size, 1) : 0 });
    }
  });
  return new Blob((await Promise.all(pieces)).flat());
}

self.onmessage = async ({ data }: MessageEvent<Question>) => {
  if ("places" in data) return void player.tables.push(new Table(data.T, data.places));
  const board = Uint8Array.from(data.board, (digit) => parseInt(digit, 18));
  for (let p; (p = needed(board)) >= 0; ) {
    waiting = true;
    try {
      await load(p);
    } catch (error) {
      if (typeof DecompressionStream === "undefined") return tell({ trouble: "browser" });
      console.error(error);
      if (PARTS[p]!.goal) continue; // it can play without a road
      tell({ trouble: "network" });
      await new Promise((done) => setTimeout(done, 3000));
    }
  }
  waiting = false;
  tell({ board: data.board, move: player.choose(board) });
  // the next part, before it is needed
  const p = ahead(board);
  if (p >= 0) load(p, PARTS[p]!.goal !== 16).catch(() => {});
};
