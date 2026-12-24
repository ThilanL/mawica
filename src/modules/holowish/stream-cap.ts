import { Transform } from "node:stream";
import { HoloStorageError } from "./errors";

/** Fails the stream as soon as more than `max` bytes pass. */
export function byteCap(max: number): Transform {
  let n = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      n += chunk.length;
      if (n > max) cb(new HoloStorageError("download", 413));
      else cb(null, chunk);
    },
  });
}
