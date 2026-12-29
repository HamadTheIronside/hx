import { expect, test } from "bun:test";
import { diskPlugin, type DiskDeps } from "../plugins/disk/index.ts";
import { createCoreApp } from "../src/host/core.ts";
import type { DiskView } from "../plugins/disk/wire.ts";

async function view(mounts: string, deps: Partial<DiskDeps> = {}, query = "") {
  const app = createCoreApp({ node: "test", version: "test", onError: () => {}, procedures: diskPlugin({
    readMounts: async () => mounts,
    statfs: async () => ({ bsize: 1024, blocks: 1000, bfree: 999, bavail: 999 }),
    timeout: () => new Promise(() => {}),
    ...deps,
  }) });
  const response = await app(new Request(`http://local/disk${query}`));
  expect(response.status).toBe(200);
  return response.json() as Promise<DiskView>;
}

test("btrfs subvolumes and aliases of another block device show one capacity per filesystem", async () => {
  const result = await view(`/dev/vda1 / btrfs rw 0 0
/dev/vda1 /home btrfs rw 0 0
/dev/dm-0 /data ext4 rw 0 0
/dev/mapper/data /data-bind ext4 rw 0 0
/dev/vdb1 /other btrfs rw 0 0
`, { deviceId: async (path) => path.startsWith("/data") ? 42 : undefined });
  expect(result.rows).toHaveLength(5);
  expect(result.grouped).toMatchObject([
    { device: "/dev/vda1", mounts: ["/", "/home"], usedBytes: 1024, usePct: 0.1 },
    { device: "/dev/dm-0", mounts: ["/data", "/data-bind"] },
    { device: "/dev/vdb1", mounts: ["/other"] },
  ]);
});

test("ZFS uses pool allocation and shows data and limited datasets, not mountpoint scaffolding", async () => {
  const mounts = `pool /pool zfs rw 0 0
pool/storage /pool/storage zfs rw 0 0
pool/empty /pool/empty zfs rw 0 0
tmpfs /run tmpfs rw 0 0
`;
  const deps: Partial<DiskDeps> = {
    readZfs: async () => ({ pools: "pool\t1000000\t240000\t760000\t24\tONLINE\n", datasets: [
      "pool\tfilesystem\t65536\t600000\t0\t0\t0\t0",
      "pool/storage\tfilesystem\t120000\t600000\t0\t0\t0\t0",
      "pool/empty\tfilesystem\t65536\t600000\t0\t0\t0\t0",
      "pool/limited\tfilesystem\t65536\t300000\t0\t400000\t0\t0",
      "pool/vm\tvolume\t90000\t600000\t-\t-\t0\t0",
    ].join("\n") }),
    hasFiles: async (mount) => mount === "/pool/storage",
  };
  const normal = await view(mounts, deps);
  expect(normal.rows).toHaveLength(4);
  expect(normal.grouped).toMatchObject([
    { device: "pool", fstype: "zpool", sizeBytes: 1000000, usedBytes: 240000, availBytes: 760000, usePct: 24, health: "ONLINE" },
    { device: "pool/storage", pool: "pool", mounts: ["/pool/storage"], usedBytes: 120000 },
    { device: "pool/limited", pool: "pool", mounts: [], refquotaBytes: 400000, availBytes: 300000 },
  ]);
  expect(normal.grouped[1]).not.toHaveProperty("availBytes");
  expect((await view(mounts, deps, "?all=true")).grouped.map((r) => r.device)).toEqual([
    "tmpfs", "pool", "pool", "pool/storage", "pool/empty", "pool/limited", "pool/vm",
  ]);
});

test("known share tags point at one remote dataset without adding capacity; other mounts are grouped by export", async () => {
  const result = await view(`photos /photos virtiofs rw 0 0
media /media virtiofs rw 0 0
media[/leaf] /mirror virtiofs rw 0 0
config /config virtiofs ro 0 0
storage:/exports /nfs nfs rw 0 0
storage:/exports /nfs-bind nfs4 rw 0 0
storage:/other /other nfs rw 0 0
`, { shares: { photos: "server:pool/storage", media: "server:pool/storage", config: "server:pool/backups/config" } });
  expect(result.rows).toHaveLength(7);
  expect(result.grouped).toMatchObject([
    { sharedFrom: "server:pool/storage", mounts: ["/photos", "/media", "/mirror"] },
    { sharedFrom: "server:pool/backups/config", mounts: ["/config"] },
    { device: "storage:/exports", mounts: ["/nfs", "/nfs-bind"] },
    { device: "storage:/other", mounts: ["/other"] },
  ]);
  expect(result.grouped[0]).not.toHaveProperty("sizeBytes");
});
