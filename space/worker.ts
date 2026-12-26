/**
 * Runs the bot beside the page, so that the game stays smooth: the page sends a board, and this answers with a move.
 *
 * It loads each part of the network when the tiles get that large. The page also sends it the endgame tables, once
 * tables.ts has worked them out.
 */
import { Table } from "./endgame.ts";
import { PIECES } from "./network.ts";
import { Player, WAIT, largest } from "./player.ts";

/**
 * What the page sends: the board as 16 digits, 0 for empty, 1 for a 2, g for a 65536. Or a table. Or which tables are
 * still being worked out.
 */
type Question = { board: string } | { T: number; places: Uint32Array } | { awaited: number[] };
/** What it gets back: a move, how the loading goes, or which table the board has to wait for. */
type Answer = { board: string; move: number } | { loading: number } | { waiting: number } | { trouble: "network" | "browser" };

const beside = (file: string) => new URL(file, self.location.href);
const tell = postMessage as (answer: Answer) => void;

const player = new Player();
let loading: Promise<void> | undefined, waiting = false;
let asked = ""; // the last board, until it has its move

/** Downloads the next part of the network and unpacks it. */
const load = (): Promise<void> =>
  (loading ??= (async () => {
    const s = player.network.sets;
    const answers = await Promise.all(Array.from({ length: PIECES[s]! }, (_, i) => fetch(beside(`network-${s}-${i}.bin`))));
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
    player.network.add(await new Response(packed.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  })().finally(() => (loading = undefined)));

self.onmessage = ({ data }: MessageEvent<Question>) => {
  if ("board" in data) asked = data.board;
  else if ("awaited" in data) player.awaited = data.awaited;
  else {
    player.tables.push(new Table(data.T, data.places));
    player.awaited = player.awaited.filter((T) => T !== data.T);
  }
  if (asked && !waiting) answer(asked);
};

async function answer(text: string): Promise<void> {
  const board = Uint8Array.from(text, (digit) => parseInt(digit, 18));
  const needed = Player.setsFor(board);
  while (player.network.sets < needed) {
    waiting = true;
    try {
      await load();
    } catch (error) {
      if (typeof DecompressionStream === "undefined") return tell({ trouble: "browser" });
      console.error(error);
      tell({ trouble: "network" });
      await new Promise((done) => setTimeout(done, 3000));
    }
  }
  waiting = false;
  if (text !== asked) return answer(asked); // another board came while this one waited for the network
  const move = player.choose(board);
  if (move === WAIT) return tell({ waiting: player.needed });
  asked = "";
  tell({ board: text, move });
  // the next part, before it is needed
  if (player.network.sets < 3 && largest(board) >= 7 + player.network.sets) load().catch(() => {});
}
