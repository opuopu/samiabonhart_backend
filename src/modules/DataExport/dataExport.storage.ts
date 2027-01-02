import { randomUUID } from 'crypto';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { putStudioObject, studioReadUrl } from '../Studio/studio.storage';
import { s3 } from '../Upload/upload.service';

// The data copies. Their folder is not one /media serves, so a file is only opened with a short signed link.

export const exportStorageOn = () => Boolean(process.env.S3_BUCKET);

export const newExportKey = (userId: string) => `exports/${userId}/${randomUUID()}.zip`;

export const putExport = (key: string, bytes: Buffer): Promise<void> => putStudioObject(key, bytes, 'application/zip');

export const exportLink = async (key: string, readyAt: Date): Promise<string> =>
  (await studioReadUrl(key, `makora-data-${readyAt.toISOString().slice(0, 10)}.zip`)).url;

/** Fine when the file is already gone. Throws when storage is off or refuses it. */
export async function removeExport(key: string): Promise<void> {
  const Bucket = process.env.S3_BUCKET;
  if (!Bucket) throw new Error('File storage is not set up');
  await s3().send(new DeleteObjectCommand({ Bucket, Key: key }));
}
