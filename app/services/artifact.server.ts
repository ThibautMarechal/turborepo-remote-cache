import type { Artifact, Team, User } from '@prisma/client';
import type { CleanPeriod } from '~/clean/CleanPeriod';
import { getDateFromPeriod } from '~/clean/utils';
import type { TurboContext } from '~/types/TurboContext';
import { DEFAULT_ORDER_BY, type OrderBy } from '~/utils/sort';
import { getStorageLimitConfig, StorageLimitStrategy } from '~/utils/storageLimit';
import { client } from './prismaClient.server';
import { CacheStorage } from './storage.server';

export function getArtifactId(turboCtx: TurboContext) {
  return `${turboCtx.team?.id ?? turboCtx.user.id}/${turboCtx.hash}`;
}

export function mapOrderBy(orderBy: OrderBy[]) {
  return orderBy.map((orderBy) => {
    const [[field, direction]] = Object.entries(orderBy);
    if (field === 'user') {
      return { user: { name: direction } };
    }
    if (field === 'team') {
      return { team: { name: direction } };
    }
    return orderBy;
  });
}

export async function insertArtifact(artifact: Omit<Artifact, 'creationDate' | 'hitCount' | 'lastHitDate'>) {
  await client.artifact.create({ data: artifact });
}

export async function hitArtifact(id: string) {
  await client.artifact.update({
    where: {
      id,
    },
    data: {
      hitCount: {
        increment: 1,
      },
      lastHitDate: new Date(),
    },
  });
}

export async function getArtifact(id: string) {
  return client.artifact.findUniqueOrThrow({
    where: {
      id,
    },
    include: {
      user: true,
      team: true,
    },
  });
}

export async function getArtifactByHash(hash: string) {
  return client.artifact.findFirst({
    where: {
      hash,
    },
    include: {
      user: true,
      team: true,
    },
  });
}

export async function existArtifactByHash(hash: string) {
  return client.artifact
    .count({
      where: {
        hash,
      },
    })
    .then((c) => c > 0);
}

export async function getArtifactDuration(id: string) {
  return client.artifact
    .findUniqueOrThrow({
      where: {
        id,
      },
    })
    .then((artifact) => artifact.duration);
}

export async function getArtifacts({ userId, teamId, skip, take, orderBy }: { userId?: string; teamId?: string; skip: number; take: number; orderBy: OrderBy[] }) {
  return client.artifact.findMany({
    orderBy: mapOrderBy(orderBy.length ? orderBy : DEFAULT_ORDER_BY),
    include: {
      user: true,
      team: true,
    },
    where: {
      userId,
      teamId,
    },
    skip,
    take,
  });
}

export async function getArtifactsCount({ userId, teamId }: { userId?: string; teamId?: string } = {}) {
  return client.artifact.count({
    where: {
      userId,
      teamId,
    },
  });
}

export async function deleteArtifact(id: string) {
  await client.artifact.delete({
    where: {
      id,
    },
  });
}

export async function getArtifactsSize({ userId, teamId }: { userId?: string; teamId?: string } = {}) {
  return await client.artifact
    .aggregate({
      _sum: {
        contentLength: true,
      },
      where: {
        userId,
        teamId,
      },
    })
    .then((res) => res._sum.contentLength ?? 0);
}

const CLEAN_BATCH_SIZE = 100;

type ArtifactWithOwner = Artifact & { user: User; team: Team | null };

/**
 * Remove the files from the storage first, then delete from the database only the artifacts
 * whose file has been successfully removed (failed ones are kept so they can be retried later).
 */
async function removeArtifacts(storage: CacheStorage, artifacts: ArtifactWithOwner[]) {
  let deletedCount = 0;
  let failedCount = 0;
  const storageCleaning = await Promise.allSettled(artifacts.map((a) => storage.removeArtifact(a)));
  const removedIds: string[] = [];
  artifacts.forEach((artifact, index) => {
    if (storageCleaning[index].status === 'rejected') {
      console.warn(`Failed to clean artifact ${artifact.id} from storage`);
      failedCount++;
    } else {
      removedIds.push(artifact.id);
    }
  });

  if (removedIds.length) {
    try {
      const { count } = await client.artifact.deleteMany({ where: { id: { in: removedIds } } });
      deletedCount += count;
    } catch (e) {
      console.warn(`Failed to clean ${removedIds.length} artifacts from database`, e);
      failedCount += removedIds.length;
    }
  }
  return { deletedCount, failedCount };
}
const runningCleanups = new Set<string>();

type CleanScope = { userId?: string; teamId?: string };

function getCleanupKey({ userId, teamId }: CleanScope) {
  return `user:${userId ?? '*'}|team:${teamId ?? '*'}`;
}

/**
 * Start the cleanup of artifacts older than the given period in background.
 * Returns immediately so the request (and the UI) is not blocked while the storage is being cleaned.
 * Only one cleanup per scope can run at the same time.
 */
export function startArtifactCleanup(period: CleanPeriod, scope: CleanScope = {}) {
  const key = getCleanupKey(scope);
  if (runningCleanups.has(key)) {
    console.log(`🚮 A cleanup is already running for ${JSON.stringify(scope)}, skipping`);
    return { started: false };
  }
  runningCleanups.add(key);
  deleteArtifactByPeriod(period, scope)
    .catch((e) => console.error(`🚮 Cleanup failed for ${JSON.stringify(scope)}`, e))
    .finally(() => runningCleanups.delete(key));
  return { started: true };
}

/**
 * Delete artifacts older than the given period, batch by batch.
 * Each batch removes the files from the storage first, then deletes from the database only the artifacts
 * whose file has been successfully removed (failed ones are kept so they can be retried by a next cleanup).
 */
export async function deleteArtifactByPeriod(period: CleanPeriod, { teamId, userId }: CleanScope = {}) {
  const fromDate = getDateFromPeriod(period);
  const where = {
    userId,
    teamId,
    OR: [
      {
        lastHitDate: null,
        creationDate: {
          lte: fromDate,
        },
      },
      {
        lastHitDate: {
          lte: fromDate,
        },
      },
    ],
  };
  console.log(`🚮 Deleting artifacts older than last ${period} for ${JSON.stringify({ userId, teamId })}`);

  const storage = new CacheStorage();
  let deletedCount = 0;
  let failedCount = 0;
  let cursor: string | undefined;

  for (;;) {
    const batch = await client.artifact.findMany({
      include: {
        user: true,
        team: true,
      },
      // Paginate on id (not with prisma cursor, as the cursor row is deleted by the previous batch)
      where: cursor ? { ...where, id: { gt: cursor } } : where,
      orderBy: { id: 'asc' },
      take: CLEAN_BATCH_SIZE,
    });
    if (batch.length === 0) {
      break;
    }
    cursor = batch[batch.length - 1].id;

    const result = await removeArtifacts(storage, batch);
    deletedCount += result.deletedCount;
    failedCount += result.failedCount;

    // Let the event loop breathe between batches so the server keeps answering other requests
    await new Promise((resolve) => setImmediate(resolve));
  }

  if (failedCount > 0) {
    console.error(`🚮 Deleted ${deletedCount} artifacts, failed to remove ${failedCount} artifacts`);
  } else {
    console.log(`🚮 Successfully deleted ${deletedCount} artifacts`);
  }
  return { deletedCount, failedCount };
}

export class StorageLimitReachedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageLimitReachedError';
  }
}

// Evictions are serialized so concurrent uploads don't compute their room on the same stale total size
let evictionQueue: Promise<unknown> = Promise.resolve();

/**
 * Make sure there is room in the storage for a new artifact of the given size, according to STORAGE_MAX_SIZE.
 * - "block" strategy: throws a StorageLimitReachedError when the new artifact would exceed the limit
 * - "evict" strategy: deletes the least recently used artifacts (oldest hit, or oldest created when never hit) until it fits
 * A new artifact bigger than the limit itself is always refused.
 */
export async function ensureStorageCapacity(incomingSize: number) {
  const { maxSize, strategy } = getStorageLimitConfig();
  if (maxSize === null) {
    return;
  }
  if (incomingSize > maxSize) {
    throw new StorageLimitReachedError(`Artifact size (${incomingSize}B) exceeds the storage limit (${maxSize}B)`);
  }
  if (strategy === StorageLimitStrategy.BLOCK) {
    const currentSize = await getArtifactsSize();
    // When the size of the incoming artifact is unknown (0), block only once the limit is reached
    if (incomingSize > 0 ? currentSize + incomingSize > maxSize : currentSize >= maxSize) {
      throw new StorageLimitReachedError(`Storage limit reached (${currentSize}B used of ${maxSize}B)`);
    }
    return;
  }
  const eviction = evictionQueue.then(() => evictArtifacts(maxSize - incomingSize));
  evictionQueue = eviction.catch(() => undefined);
  await eviction;
}

/**
 * Delete the least recently used artifacts until the total size is lower or equal to the target size.
 */
async function evictArtifacts(targetSize: number) {
  const storage = new CacheStorage();
  let currentSize = await getArtifactsSize();
  if (currentSize <= targetSize) {
    return;
  }
  console.log(`🚮 Storage limit: evicting least recently used artifacts (${currentSize}B used, target ${targetSize}B)`);
  let deletedCount = 0;
  let failedCount = 0;
  const failedIds = new Set<string>();

  while (currentSize > targetSize) {
    const oldest = await client.$queryRaw<{ id: string; contentLength: number }[]>`
      SELECT "id", "contentLength" FROM "Artifact"
      ORDER BY COALESCE("lastHitDate", "creationDate") ASC, "id" ASC
      LIMIT ${CLEAN_BATCH_SIZE + failedIds.size}`;
    // Only take what is needed to get under the target size
    const ids: string[] = [];
    let toFree = currentSize - targetSize;
    for (const artifact of oldest) {
      if (toFree <= 0) {
        break;
      }
      if (failedIds.has(artifact.id)) {
        continue;
      }
      ids.push(artifact.id);
      toFree -= artifact.contentLength;
    }
    if (ids.length === 0) {
      break;
    }
    const artifacts = await client.artifact.findMany({ where: { id: { in: ids } }, include: { user: true, team: true } });
    const result = await removeArtifacts(storage, artifacts);
    deletedCount += result.deletedCount;
    failedCount += result.failedCount;
    if (result.failedCount > 0) {
      const remaining = await client.artifact.findMany({ where: { id: { in: ids } }, select: { id: true } });
      remaining.forEach(({ id }) => failedIds.add(id));
    }
    currentSize = await getArtifactsSize();
  }

  if (failedCount > 0) {
    console.error(`🚮 Storage limit: evicted ${deletedCount} artifacts, failed to remove ${failedCount} artifacts`);
  } else {
    console.log(`🚮 Storage limit: evicted ${deletedCount} artifacts`);
  }
  if (currentSize > targetSize) {
    throw new StorageLimitReachedError(`Unable to free enough storage (${currentSize}B used, target ${targetSize}B)`);
  }
}
