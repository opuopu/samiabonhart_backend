import { prisma } from '../lib/prisma';
import { removeObjects } from '../modules/Studio/studio.files.storage';

const KEEP_MS = 24 * 60 * 60 * 1000;
const BATCH = 500;

/**
 * Uploads for a chat, help ticket or report, 24 hours after they were started. A file that was sent is a checked copy
 * under another key, so only what nobody sent, or what stayed behind, is removed here.
 */
export async function runUnsentUploadCleanup(now: Date = new Date()): Promise<number> {
  if (!process.env.S3_BUCKET) return 0;
  let gone = 0;
  for (;;) {
    const rows = await prisma.pendingUpload.findMany({ where: { createdAt: { lt: new Date(now.getTime() - KEEP_MS) } }, orderBy: { createdAt: 'asc' }, take: BATCH });
    if (!rows.length) return gone;
    const keys = rows.map((r) => r.key);
    // Storage first: when it fails the rows stay, and the next run tries again.
    await removeObjects(keys);
    gone += (await prisma.pendingUpload.deleteMany({ where: { key: { in: keys } } })).count;
  }
}
