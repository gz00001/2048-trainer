/**
 * Runs the bot beside the page, so that the game stays smooth: the page sends a board, and this answers with a move.
 *
 * It loads each part of the network when the tiles get that large. The page also sends it the endgame tables, once
 * tables.ts has worked them out.
 */
import { Table } from "./endgame.ts";
import { Player, largest } from "./player.ts";

/** What the page sends: the board as 16 digits, 0 for empty, 1 for a 2, g for a 65536. Or a table. */
type Question = { board: string } | { T: number; places: Uint32Array };
/** What it gets back: a move, or how the loading goes. */
type Answer = { board: string; move: number } | { loading: number } | { trouble: "network" | "browser" };

const beside = (file: string) => new URL(file, self.location.href);
const tell = postMessage as (answer: Answer) => void;

const player = new Player();
let loading: Promise<void> | undefined, waiting = false;

/** Downloads the next part of the network and unpacks it. */
const load = (): Promise<void> =>
  (loading ??= (async () => {
    const answer = await fetch(beside(`network-${player.network.sets}.bin`));
    if (!answer.ok || !answer.body) throw new Error(`the server answered ${answer.status}`);
    const size = Number(answer.headers.get("content-length"));
    let got = 0;
    const counted = answer.body.pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(part, to) {
          got += part.length;
          if (waiting) tell({ loading: size ? Math.min(got / size, 1) : 0 });
          to.enqueue(part);
        },
      }),
    );
    player.network.add(await new Response(counted.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  })().finally(() => (loading = undefined)));

self.onmessage = async ({ data }: MessageEvent<Question>) => {
  if ("places" in data) return void player.tables.push(new Table(data.T, data.places));
  const board = Uint8Array.from(data.board, (digit) => parseInt(digit, 18));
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
  tell({ board: data.board, move: player.choose(board) });
  // the next part, before it is needed
  if (player.network.sets < 3 && largest(board) >= 7 + player.network.sets) load().catch(() => {});
};
