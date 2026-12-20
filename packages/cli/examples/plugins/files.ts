// `hx @lab files put --file ./a.pdf --name a.pdf` and `hx @lab files get --name a.pdf`: move files to and from one
// folder on the host. `upload` and `download` make the body the file itself; the client streams it, verifies a
// download's size and SHA-256, and never overwrites a local file.
import { defineModule, fail, fileResponse, safeFileName } from "@hx-exec/sdk";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const folder = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "hx-example-files");

/** The stored path for a name that is already a plain filename. */
const pathOf = (name: string | null) => name && safeFileName(name) === name && !name.startsWith(".")
  ? join(folder, name) : fail(400, "Invalid name", "use a plain filename that does not start with a dot");

async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export const procedures = defineModule("files", [{
  action: "put", summary: "Store a file without overwriting", method: "POST", path: "/files/put",
  // The client fills in size and sha256.
  query: { name: { type: "string" }, size: { type: "integer" }, sha256: { type: "string" } },
  requiredQuery: ["name", "size", "sha256"], upload: {}, maxBodyBytes: 1024 * 1024 * 1024,
  hx: { readOnly: false, scope: "actions" }, response: { type: "object" },
  handler: async ({ url, request }) => {
    const path = pathOf(url.searchParams.get("name"));
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const temporary = join(folder, `.${randomUUID()}.part`);
    try {
      await pipeline(Readable.fromWeb((request.body ?? new Blob().stream()) as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(temporary, { mode: 0o600 }));
      const { size } = await stat(temporary);
      if (size !== Number(url.searchParams.get("size")) || await digest(temporary) !== url.searchParams.get("sha256")) fail(400, "The file arrived incomplete or changed");
      await link(temporary, path).catch((e: NodeJS.ErrnoException) => { if (e.code === "EEXIST") fail(409, "That name is taken"); throw e; });
      return { stored: url.searchParams.get("name"), bytes: size };
    } finally {
      await unlink(temporary).catch(() => {});
    }
  },
}, {
  action: "get", summary: "Fetch a stored file", method: "GET", path: "/files/get", download: true,
  query: { name: { type: "string" } }, requiredQuery: ["name"], hx: { readOnly: true, scope: "read" }, response: {},
  handler: async ({ url }) => {
    const name = url.searchParams.get("name")!;
    const path = pathOf(name);
    const info = await stat(path).catch(() => fail(404, "No such file"));
    return fileResponse(Bun.file(path), { size: info.size, sha256: await digest(path), name });
  },
}]);
