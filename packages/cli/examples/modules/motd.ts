// Example local plugin (write): show and set a one-line note in this host's state directory.
//   hx @<node> motd show
//   hx @<node> motd set --text "backups paused until Friday" --yes
// A write is `readOnly: false`: the client asks for confirmation (or --yes) and sends it exactly once.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defineModule } from "@hx-exec/sdk";

const FILE = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "hx", "motd.txt");
const LINE = /^[^\p{Cc}\p{Cf}]{1,200}$/u;
const note = { type: "object", required: ["text"], properties: { text: { type: "string" } } };
const bad = (error: string) => Response.json({ error }, { status: 400 });

export const procedures = defineModule("motd", [
  {
    action: "show", summary: "Show this host's note", method: "GET", path: "/motd",
    hx: { readOnly: true, scope: "read" }, response: note,
    handler: async () => ({ text: await readFile(FILE, "utf8").catch(() => "") }),
  },
  {
    action: "set", summary: "Replace this host's note", method: "POST", path: "/motd",
    hx: { readOnly: false, scope: "actions" }, response: note,
    body: { type: "object", required: ["text"], properties: { text: { type: "string", description: "One line, at most 200 characters" } } },
    handler: async ({ request }) => {
      const body = await request.json().catch(() => undefined) as { text?: unknown } | undefined;
      // Handlers validate their own input: the schema is for clients.
      if (typeof body?.text !== "string" || !LINE.test(body.text)) return bad("text: one line of printable text, 1-200 characters");
      await mkdir(dirname(FILE), { recursive: true, mode: 0o700 });
      await writeFile(`${FILE}.tmp`, body.text, { mode: 0o600 });
      await rename(`${FILE}.tmp`, FILE);
      return { text: body.text };
    },
  },
]);
