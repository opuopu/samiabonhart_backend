import { Buffer } from 'buffer';
import { Readable } from 'stream';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand,
  ListMultipartUploadsCommand, ListObjectsV2Command, ListPartsCommand, PutObjectCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { s3 } from '../Upload/upload.service';
import { SNIFF_BYTES, STUDIO_FILE_URL_SECONDS, STUDIO_PART_URL_SECONDS } from './studio.fileTypes';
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

const errorOf = (err: unknown) => err as { name?: string; $metadata?: { httpStatusCode?: number } };

// Large files go up in parts. An upload that stopped goes on with the parts that are missing.
// The client without the extra checksum is used here too, so parts sent by the app need none.

export type TStoredPart = { partNumber: number; sizeBytes: number; etag: string };

export async function startParts(key: string, mime: string): Promise<string> {
  const out = await uploadSigner().send(new CreateMultipartUploadCommand({ Bucket: bucket(), Key: key, ContentType: mime }));
  if (!out.UploadId) throw new Error('Storage did not start the upload');
  return out.UploadId;
}

/** The size is signed, so a part cannot be larger than it should be. */
export const partLink = (key: string, uploadId: string, partNumber: number, sizeBytes: number): Promise<string> =>
  getSignedUrl(
    uploadSigner(),
    new UploadPartCommand({ Bucket: bucket(), Key: key, UploadId: uploadId, PartNumber: partNumber, ContentLength: sizeBytes }),
    { expiresIn: STUDIO_PART_URL_SECONDS },
  );

/** The parts storage has, or null when the upload is no longer open. */
export async function storedParts(key: string, uploadId: string): Promise<TStoredPart[] | null> {
  const parts: TStoredPart[] = [];
  let PartNumberMarker: string | undefined;
  try {
    do {
      const page = await uploadSigner().send(new ListPartsCommand({ Bucket: bucket(), Key: key, UploadId: uploadId, PartNumberMarker }));
      for (const p of page.Parts ?? []) if (p.PartNumber && p.ETag) parts.push({ partNumber: p.PartNumber, sizeBytes: p.Size ?? 0, etag: p.ETag });
      PartNumberMarker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
    } while (PartNumberMarker);
    return parts;
  } catch (err) {
    if (errorOf(err).name === 'NoSuchUpload' || errorOf(err).$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

/** False when the upload was closed in the meantime or a part has changed since it was listed. */
export async function joinParts(key: string, uploadId: string, parts: TStoredPart[]): Promise<boolean> {
  const Parts = [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => ({ PartNumber: p.partNumber, ETag: p.etag }));
  try {
    await uploadSigner().send(new CompleteMultipartUploadCommand({ Bucket: bucket(), Key: key, UploadId: uploadId, MultipartUpload: { Parts } }));
    return true;
  } catch (err) {
    if (['NoSuchUpload', 'InvalidPart'].includes(errorOf(err).name ?? '')) return false;
    throw err;
  }
}

/** Removes the parts of an upload that will not be finished. Fine when it is already closed. */
export async function abortParts(key: string, uploadId: string): Promise<void> {
  try {
    await uploadSigner().send(new AbortMultipartUploadCommand({ Bucket: bucket(), Key: key, UploadId: uploadId }));
  } catch (err) {
    if (errorOf(err).name !== 'NoSuchUpload' && errorOf(err).$metadata?.httpStatusCode !== 404) throw err;
  }
}

/** The file as a stream, for the virus scan. */
export async function openObject(key: string): Promise<Readable> {
  const out = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
  if (!(out.Body instanceof Readable)) throw new Error('Storage gave no file');
  return out.Body;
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
    const e = errorOf(err);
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
export async function removeCreatorFolder(creatorId: string, keepContracts: string[] = []): Promise<number> {
  const removed = await removeFolder(studioKeyPrefix(creatorId), keepContracts.map((id) => contractFolder(creatorId, id)));
  await abortFolder(studioKeyPrefix(creatorId));
  return removed;
}

/** Parts of unfinished uploads are not listed as files, so they are looked up on their own. */
async function abortFolder(Prefix: string): Promise<void> {
  if (!process.env.S3_BUCKET) return;
  for (;;) {
    const page = await s3().send(new ListMultipartUploadsCommand({ Bucket: bucket(), Prefix }));
    const open = (page.Uploads ?? []).filter((u) => u.Key?.startsWith(Prefix) && u.UploadId);
    for (const u of open) await abortParts(u.Key as string, u.UploadId as string);
    // Aborted uploads leave the list, so the first page is asked again.
    if (!page.IsTruncated || !open.length) return;
  }
}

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
