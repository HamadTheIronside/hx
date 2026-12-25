// Operations that answer with a picture (`responseImages`): the bytes go to stdout or a new `--out` file and never
// through a text decoder. MCP returns them as image content instead, so `--out` exists only on the command line.
import { Buffer } from "node:buffer";
import { exists, saveNewFile } from "./file-transfer.ts";
import { HxError } from "./tailnet-inventory.ts";
import type { Deps, Flag, Operation } from "./types.ts";

export const MAX_PICTURE_BYTES = 8 * 1024 * 1024;

export const returnsPicture = (op: Operation): boolean => !op.download && !!op.responseImages?.length;

const OUT: Flag = { name: "out", prop: "out", in: "local", required: false, schema: { type: "string", minLength: 1 },
  description: "New file for the picture (never overwrites); default: raw bytes on stdout" };

/** The operation as the command line takes it: a picture also accepts `--out`, unless the host's own flag has that name. */
export const withOut = (op: Operation): Operation =>
  returnsPicture(op) && !op.flags.some((f) => f.name === OUT.name) ? { ...op, flags: [...op.flags, OUT] } : op;

export const pictureHelp = (op: Operation): string =>
  `output: a picture (${op.responseImages!.join(", ")}) as raw bytes; redirect or pipe it, or save it with --out <path>.\n`
  + "On a terminal it needs --out. --json needs --out too, and prints the saved file's path, size and type";

/** The media type of a response, without its parameters. */
export const mediaType = (res: Response): string => res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";

export async function readPicture(res: Response): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("Missing image body");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks);
      length += value.byteLength;
      if (length > MAX_PICTURE_BYTES) {
        await reader.cancel();
        throw new Error("Image exceeds the 8 MiB response limit");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}

/** Refuse, before anything is sent, a call whose picture would have nowhere safe to go. */
export async function checkPictureTarget(command: string, file: string | undefined, json: boolean, deps: Deps): Promise<void> {
  if (file !== undefined) {
    if (await exists(file)) throw new HxError(`${file} already exists and was not changed; choose another --out`);
  } else if (json) {
    throw new HxError(`"${command}" answers with a picture, which --json cannot print; drop --json, or add --out <path>`, 2);
  } else if (deps.tty.stdout) {
    throw new HxError(`"${command}" answers with a picture; pass --out <path>, or redirect or pipe the output`, 2);
  }
}

/** Write the picture out. With `--out` the result is the receipt to print; without it the bytes are the output. */
export async function deliverPicture(bytes: Uint8Array, type: string, file: string | undefined, deps: Deps): Promise<{ file: string; bytes: number; type: string } | undefined> {
  if (file === undefined) {
    deps.outBytes(bytes);
    return undefined;
  }
  if (!await saveNewFile(file, bytes)) throw new HxError(`${file} already exists and was not changed; choose another --out`);
  return { file, bytes: bytes.byteLength, type };
}
