/**
 * Runs the bot beside the page, so that the game stays smooth: the page sends a board, and this answers with a move.
 *
 * It loads each part of what the bot has learned when the tiles get that large. On a computer the page also sends it an
 * endgame table, once tables.ts has worked it out.
 */
import { Table } from "./endgame.ts";
import { PIECES } from "./network.ts";
import { Player, largest } from "./player.ts";
import { ROAD_PIECES, Road } from "./road.ts";

/** What the page sends: the board as 16 digits, 0 for empty, 1 for a 2, g for a 65536. Or a table. */
type Question = { board: string } | { T: number; places: Uint32Array };
/** What it gets back: a move, or how the loading goes. */
type Answer = { board: string; move: number } | { loading: number } | { trouble: "network" | "browser" };

const beside = (file: string) => new URL(file, self.location.href);
const tell = postMessage as (answer: Answer) => void;

const player = new Player();
let loading: Promise<void> | undefined, waiting = false;
let parts = PIECES.length + 1; // the network's, and the one for the road to a 32768

/** Downloads the next part and unpacks it. */
const load = (): Promise<void> =>
  (loading ??= (async () => {
    const s = player.network.sets, road = s === PIECES.length, name = road ? "road" : `network-${s}`;
    const answers = await Promise.all(Array.from({ length: road ? ROAD_PIECES : PIECES[s]! }, (_, i) => fetch(beside(`${name}-${i}.bin`))));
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
    const packed = new Blob((await Promise.all(pieces)).flat());
    const data = await new Response(packed.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    if (road) player.road = new Road(data);
    else player.network.add(data);
  })().finally(() => (loading = undefined)));

self.onmessage = async ({ data }: MessageEvent<Question>) => {
  if ("places" in data) return void player.tables.push(new Table(data.T, data.places));
  const board = Uint8Array.from(data.board, (digit) => parseInt(digit, 18));
  const needed = Player.partsFor(board);
  while (player.parts < Math.min(needed, parts)) {
    waiting = true;
    try {
      await load();
    } catch (error) {
      if (typeof DecompressionStream === "undefined") return tell({ trouble: "browser" });
      console.error(error);
      if (player.parts === PIECES.length) parts--; // it can play without the one for the road
      else {
        tell({ trouble: "network" });
        await new Promise((done) => setTimeout(done, 3000));
      }
    }
  }
  waiting = false;
  tell({ board: data.board, move: player.choose(board) });
  // the next part, before it is needed
  if (player.parts < parts && largest(board) >= [0, 8, 9, 12][player.parts]!) load().catch(() => {});
};
