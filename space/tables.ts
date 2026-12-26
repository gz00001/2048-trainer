/** Works out an endgame table for the page, beside everything else. The page hands it on to the bot (worker.ts). */
import { Table } from "./endgame.ts";

const send = postMessage as (message: unknown, moved?: Transferable[]) => void;
self.onmessage = ({ data: T }: MessageEvent<number>) => {
  const table = new Table(T);
  table.progress = (share) => send({ share });
  table.make();
  send({ T, places: table.places }, [table.places.buffer as ArrayBuffer]);
};
