import { describe, expect, test } from "bun:test";
import { peerArgv, shQuote, sshArgv } from "../src/remote.ts";

describe("ssh command construction", () => {
  test("quoting preserves arguments exactly", () => {
    expect(shQuote("plain-arg_1.2")).toBe("plain-arg_1.2");
    expect(shQuote("a b")).toBe("'a b'");
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    const argv = sshArgv({ name: "server", dns: "server.tail1234.ts.net", ips: [], online: true, self: false }, ["ls", "-la", "/my dir", "$HOME"]);
    expect(argv.slice(-3)).toEqual(["root@server.tail1234.ts.net", "--", ": hx-ssh-v1; ls -la '/my dir' '$HOME'"]);
    expect(argv).toContain("BatchMode=yes");
    expect(argv).toContain("HostKeyAlias=server.tail1234.ts.net");
    // With a Tailscale IP the IP is dialled (no MagicDNS needed), the host key stays keyed by name.
    const byIp = sshArgv({ name: "server", dns: "server.tail1234.ts.net.", ips: ["100.64.0.2"], online: true, self: false }, ["true"]);
    expect(byIp.slice(-3)).toEqual(["root@100.64.0.2", "--", ": hx-ssh-v1; true"]);
    expect(byIp).toContain("HostKeyAlias=server.tail1234.ts.net");
  });
});

describe("hx @node run", () => {
  test("this device runs locally through sh -c with the same quoting", async () => {
    expect(peerArgv({ name: "laptop", dns: "laptop.tail1234.ts.net", ips: ["100.64.0.9"], online: true, self: true }, ["echo", "a b", "$HOME"])).toEqual(["sh", "-c", "echo 'a b' '$HOME'"]);
  });
});
