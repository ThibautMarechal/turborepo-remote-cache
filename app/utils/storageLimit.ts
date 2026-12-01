export enum StorageLimitStrategy {
  /** Refuse new artifacts once the limit is reached */
  BLOCK = 'block',
  /** Delete the least recently used artifacts (oldest hit, or oldest never hit) to make room */
  EVICT = 'evict',
}

export type StorageLimitConfig = {
  /** Max total size of the artifacts in bytes, null when unlimited */
  maxSize: number | null;
  strategy: StorageLimitStrategy;
};

const UNITS: Record<string, number> = {
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

/**
 * Parse a human readable size ("500MB", "10 GB", "1.5t", "1073741824") into bytes.
 * Units are binary (1KB = 1024B), plain numbers are bytes.
 */
export function parseSize(value: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/i.exec(value);
  if (!match) {
    throw new Error(`Invalid size "${value}"`);
  }
  const [, amount, unit] = match;
  const multiplier = UNITS[(unit || 'b').toLowerCase()];
  if (multiplier === undefined) {
    throw new Error(`Invalid size unit "${unit}" in "${value}" (expected one of B, KB, MB, GB, TB)`);
  }
  return Math.floor(Number.parseFloat(amount) * multiplier);
}

export function getStorageLimitConfig(env: Record<string, string | undefined> = process.env): StorageLimitConfig {
  const { STORAGE_MAX_SIZE, STORAGE_MAX_SIZE_STRATEGY } = env;
  const maxSize = STORAGE_MAX_SIZE?.trim() ? parseSize(STORAGE_MAX_SIZE) : null;
  if (maxSize !== null && maxSize <= 0) {
    throw new Error('Expected STORAGE_MAX_SIZE to be greater than 0');
  }
  const strategy = (STORAGE_MAX_SIZE_STRATEGY?.trim().toLowerCase() || StorageLimitStrategy.BLOCK) as StorageLimitStrategy;
  if (!Object.values(StorageLimitStrategy).includes(strategy)) {
    throw new Error(`Expected STORAGE_MAX_SIZE_STRATEGY to be one of ${Object.values(StorageLimitStrategy).join(', ')}`);
  }
  return { maxSize, strategy };
}
