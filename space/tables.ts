/** Works out the endgame tables beside everything else. The page hands them on to the bot (worker.ts). */
import { MAKING, Table } from "./endgame.ts";

const send = postMessage as (message: unknown, moved?: Transferable[]) => void;
for (const T of MAKING) {
  const table = new Table(T);
  table.make();
  send({ T, places: table.places }, [table.places.buffer as ArrayBuffer]);
}
send("done");
