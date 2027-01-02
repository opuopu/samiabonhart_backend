import { Buffer } from 'buffer';
import { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { s3 } from '../Upload/upload.service';
import { SNIFF_BYTES, STUDIO_FILE_URL_SECONDS } from './studio.fileTypes';
import { contractFolder, studioKeyPrefix } from './studio.storage';

// Storage calls for the creator's own Studio files. The bucket is private; only signed links open a file.

const bucket = () => {
  if (!process.env.S3_BUCKET) throw codedError(httpStatus.SERVICE_UNAVAILABLE, 'File storage is not available right now. Try again later.', 'STUDIO_STORAGE_OFF');
  return process.env.S3_BUCKET;
};

/** Signs upload links without the checksum the SDK adds by itself: at signing time there is no file to check. */
let signer: S3Client | null = null;
const uploadSigner = () =>
  (signer ??= new S3Client({
    region: process.env.S3_REGION || 'auto',
    endpoint: process.env.S3_ENDPOINT || undefined,
    forcePathStyle: Boolean(process.env.S3_ENDPOINT),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID || '', secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '' },
  }));

/**
 * Size and type are signed, so only the declared file fits. If-None-Match lets the link work once:
 * a checked file cannot be swapped for another one while the link is still valid.
 */
export async function uploadLink(key: string, mime: string, sizeBytes: number) {
  const command = new PutObjectCommand({ Bucket: bucket(), Key: key, ContentType: mime, ContentLength: sizeBytes, IfNoneMatch: '*' });
  const uploadUrl = await getSignedUrl(uploadSigner(), command, { expiresIn: STUDIO_FILE_URL_SECONDS, signableHeaders: new Set(['content-type']) });
  return { uploadUrl, headers: { 'Content-Type': mime, 'If-None-Match': '*' } };
}

/** Real size and first bytes of a stored file, or null when nothing was uploaded. */
export async function inspectObject(key: string): Promise<{ sizeBytes: number; start: Buffer } | null> {
  const Bucket = bucket();
  try {
    const head = await s3().send(new HeadObjectCommand({ Bucket, Key: key }));
    const sizeBytes = head.ContentLength ?? 0;
    if (!sizeBytes) return { sizeBytes: 0, start: Buffer.alloc(0) };
    const part = await s3().send(new GetObjectCommand({ Bucket, Key: key, Range: `bytes=0-${SNIFF_BYTES - 1}` }));
    return { sizeBytes, start: Buffer.from((await part.Body?.transformToByteArray()) ?? []) };
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

export async function downloadLink(key: string, file: { name: string; mime: string; inline: boolean }): Promise<string> {
  const plain = file.name.replace(/[^\w.\- ]+/g, '_');
  const utf8 = encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const command = new GetObjectCommand({
    Bucket: bucket(),
    Key: key,
    ResponseContentType: file.mime,
    ResponseContentDisposition: `${file.inline ? 'inline' : 'attachment'}; filename="${plain}"; filename*=UTF-8''${utf8}`,
  });
  return getSignedUrl(s3(), command, { expiresIn: STUDIO_FILE_URL_SECONDS });
}

export async function removeObjects(keys: string[]): Promise<void> {
  if (!keys.length) return;
  const out = await s3().send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
  if (out.Errors?.length) throw new Error(`Storage kept ${out.Errors.length} of ${keys.length} files`);
}

/** Everything in the creator's Studio folder, except the folders of these contracts. */
export const removeCreatorFolder = (creatorId: string, keepContracts: string[] = []): Promise<number> =>
  removeFolder(studioKeyPrefix(creatorId), keepContracts.map((id) => contractFolder(creatorId, id)));

export const removeContractFolder = (creatorId: string, contractId: string): Promise<number> => removeFolder(contractFolder(creatorId, contractId), []);

async function removeFolder(Prefix: string, keep: string[]): Promise<number> {
  if (!process.env.S3_BUCKET) return 0;
  let removed = 0;
  let ContinuationToken: string | undefined;
  do {
    const page = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix, ContinuationToken }));
    const keys = (page.Contents ?? []).map((o) => o.Key).filter((k): k is string => !!k && k.startsWith(Prefix) && !keep.some((folder) => k.startsWith(folder)));
    await removeObjects(keys);
    removed += keys.length;
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return removed;
}
