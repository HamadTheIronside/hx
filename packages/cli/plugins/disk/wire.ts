export interface Filesystem {
  device: string;
  fstype: string;
  mount: string;
  sizeBytes: number;
  usedBytes: number;
  availBytes: number;
  usePct: number;
  deviceId?: number;
}

export const apfsContainer = (device: string) => /^\/dev\/(disk\d+)s\d+(?:s\d+)?$/.exec(device)?.[1];

export interface DiskGroup {
  device: string;
  fstype: string;
  mounts: string[];
  sizeBytes?: number;
  usedBytes?: number;
  availBytes?: number;
  usePct?: number;
  health?: string;
  pool?: string;
  sharedFrom?: string;
  quotaBytes?: number;
  refquotaBytes?: number;
  reservationBytes?: number;
  refreservationBytes?: number;
}

export interface PhysicalDisk {
  device: string;
  model?: string;
  serial?: string;
  sizeBytes?: number;
  transport?: string;
  type: string;
  power?: string;
  smartHealth?: string;
  tempC?: number;
  powerOnHours?: number;
  uses: string[];
}

export interface AbsentDisk {
  name: string;
  bus: string;
  state: string;
  link: string;
}

export interface DiskView {
  rows: Filesystem[];
  grouped: DiskGroup[];
  physicalDisks?: PhysicalDisk[];
  absentDisks?: AbsentDisk[];
  warnings: string[];
}

export const allDiskDescription = "Include pseudo filesystems and all ZFS datasets in the grouped view. Raw rows stay complete";
