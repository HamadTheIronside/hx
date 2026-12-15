# disk plugin changelog

The `disk` official plugin (`disk.usage`, `GET /disk`). Until it is released on
its own, its version is the hx build version (`YYYY.MM.DD-<sha>`); each heading
below is the date part of the first build that carries the change.

## 2026.12.15

- macOS: mounts from `mount`, usage from statfs; system volumes beside Data, devfs and
  Time Machine snapshots are left out. Physical disks come from `diskutil` (bus, model,
  SMART status, the volumes on each disk).

## 2026.12.14

- Official plugin `disk`, read-only, in the public host's read-only preset; the
  fleet host enables it from the catalog with site disk inventory.
- Owns its real IO, so `plugins/disk/index.ts` also loads by file path from a
  host config with nothing injected.
- Extracted as the `@hx/sdk` reference plugin; response schema and wire types
  live with the plugin.

## 2026.12.11

- Physical disks (`lsblk`, guarded SMART that never wakes a sleeping SATA disk)
  and configured absent disks.
- Unique filesystems grouped by device, native ZFS pool usage and datasets with
  data or limits; `--all` adds pseudo filesystems and every dataset.
- First light-host plugin: filesystem usage from `/proc/mounts` and `statfs`.
