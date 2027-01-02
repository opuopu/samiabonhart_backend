import { DeleteObjectsCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Attachment } from '../../../generated/prisma/client';
import { logger } from '../../lib/logger';
import { MEDIA_READ_SECONDS } from '../Upload/upload.constant';
import { s3 } from '../Upload/upload.service';

// What an answer shows of an attachment. Callers have checked who asks: an address here opens the file for anyone who has it.

export type TAttachmentOut = {
  id: string; kind: 'image' | 'pdf'; name: string; sizeBytes: number; width: number | null; height: number | null;
  status: 'READY' | 'CHECKING' | 'REMOVED'; url: string | null;
};

/** For a query: the files in the order they were sent. */
export const WITH_FILES = { attachments: { orderBy: { position: 'asc' } } } as const;

const FOLDER = /^users\/[^/]+\/attachments\//;
/** Files of a chat, ticket or report. They are never opened through the open /media route. */
export const isAttachmentKey = (key: string) => FOLDER.test(key);

/** A signed address for one hour, or null when storage is not set up. */
export async function attachmentUrl(key: string, name?: string): Promise<string | null> {
  const Bucket = process.env.S3_BUCKET;
  if (!Bucket) return null;
  const utf8 = encodeURIComponent(name ?? 'file').replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  try {
    return await getSignedUrl(s3(), new GetObjectCommand({
      Bucket,
      Key: key,
      ResponseContentType: key.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
      ResponseContentDisposition: `inline; filename*=UTF-8''${utf8}`,
    }), { expiresIn: MEDIA_READ_SECONDS });
  } catch (err) {
    logger.warn({ err }, 'attachment address not made');
    return null;
  }
}

async function one(a: Attachment): Promise<TAttachmentOut> {
  return {
    id: a.id, kind: a.kind, name: a.name, sizeBytes: a.sizeBytes, width: a.width, height: a.height, status: a.status,
    url: a.status === 'READY' ? await attachmentUrl(a.storageKey, a.name) : null,
  };
}

export const attachmentsOut = (rows?: Attachment[] | null): Promise<TAttachmentOut[]> => Promise.all((rows ?? []).map(one));

/** The same row, with its files as the apps get them. Always an array. */
export async function withFiles<T extends object>(row: T): Promise<Omit<T, 'attachments'> & { attachments: TAttachmentOut[] }> {
  return { ...row, attachments: await attachmentsOut((row as { attachments?: Attachment[] | null }).attachments) };
}

/** One line for a push and the inbox when there is no text: "Photo", "3 photos", "File: name.pdf". */
export function filesLine(files: { kind: string; name: string }[]): string {
  if (!files.length) return '';
  if (files.every((f) => f.kind === 'image')) return files.length === 1 ? 'Photo' : `${files.length} photos`;
  return files.length === 1 ? `File: ${files[0].name}` : `${files.length} files`;
}

/** Best effort: what stays behind goes when the account is deleted. */
export async function removeQuietly(keys: string[]): Promise<void> {
  const Bucket = process.env.S3_BUCKET;
  if (!Bucket || !keys.length) return;
  try {
    const out = await s3().send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
    if (out.Errors?.length) logger.warn({ kept: out.Errors.length }, 'attachment files not removed from storage');
  } catch (err) {
    logger.warn({ err, files: keys.length }, 'attachment files not removed from storage');
  }
}
