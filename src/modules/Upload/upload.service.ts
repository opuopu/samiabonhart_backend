import { randomUUID } from 'crypto';
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { apiPublicUrl } from '../../lib/apiPublicUrl';
import { prisma } from '../../lib/prisma';
import { assertPdfOn } from '../Attachment/attachment.pdfOn';
import {
  ALLOWED_TYPES,
  AVATAR_MAX_BYTES,
  MAX_SIZE_BYTES,
  MEDIA_PURPOSE,
  MEDIA_READ_SECONDS,
  PRESIGN_EXPIRES_SECONDS,
  PRIVATE_PURPOSE,
  TUploadPurpose,
} from './upload.constant';

let client: S3Client | null = null;
export const s3 = () =>
  (client ??= new S3Client({
    region: process.env.S3_REGION || 'auto',
    endpoint: process.env.S3_ENDPOINT || undefined,
    // Our storage hosts (MinIO, R2) take the bucket in the path; a bucket subdomain does not resolve.
    forcePathStyle: Boolean(process.env.S3_ENDPOINT),
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
    },
  }));

/** Every key lives under the owner's folder: users/<userId>/<purpose>/<uuid>.<ext> */
export const userKeyPrefix = (userId: string) => `users/${userId}/`;

/**
 * Where files are read from. The bucket is private, so without S3_PUBLIC_BASE_URL (a CDN) links go
 * through our own /media route, which redirects to a short-lived signed address.
 */
const publicBase = () => {
  const { S3_PUBLIC_BASE_URL } = process.env;
  if (S3_PUBLIC_BASE_URL) return S3_PUBLIC_BASE_URL.replace(/\/$/, '');
  return `${apiPublicUrl()}/api/v1/media`;
};

export const publicUrlFor = (key: string) => `${publicBase()}/${key}`;

const FILE_NAME = new RegExp(`^[0-9a-f-]{36}\\.(${Object.values(ALLOWED_TYPES).map((t) => t.ext).join('|')})$`);

const MEDIA_KEY = new RegExp(`^users/[0-9a-f-]{36}/(${MEDIA_PURPOSE.join('|')})/[0-9a-f-]{36}\\.(${Object.values(ALLOWED_TYPES).map((t) => t.ext).join('|')})$`);

/** Signed read address for one uploaded file, or null when the path is not a file name we make. */
export async function signedReadUrl(key: string): Promise<string | null> {
  if (!MEDIA_KEY.test(key) || !process.env.S3_BUCKET) return null;
  return getSignedUrl(s3(), new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }), { expiresIn: MEDIA_READ_SECONDS });
}

/**
 * True only when the URL points at a file inside this user's own folder. With a purpose, the URL must
 * be exactly one file we named in that purpose's folder: no sub-path, query or "..".
 */
export const isOwnMediaUrl = (userId: string, url: string, purpose?: TUploadPurpose): boolean => {
  const prefix = publicUrlFor(`${userKeyPrefix(userId)}${purpose ? `${purpose}/` : ''}`);
  return url.startsWith(prefix) && (!purpose || FILE_NAME.test(url.slice(prefix.length)));
};

const createPresignedUpload = async (
  userId: string,
  input: { purpose: TUploadPurpose; contentType: string; sizeBytes: number },
) => {
  const type = ALLOWED_TYPES[input.contentType];
  if (!type) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This file type is not allowed');
  }
  if (input.purpose === 'avatar' && type.kind !== 'image') {
    throw new AppError(httpStatus.BAD_REQUEST, 'Avatar must be an image');
  }
  if (input.purpose === 'cover' && type.kind !== 'image') {
    throw new AppError(httpStatus.BAD_REQUEST, 'Cover must be an image');
  }
  const isPrivate = (PRIVATE_PURPOSE as readonly string[]).includes(input.purpose);
  if (isPrivate && type.kind === 'video') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      input.purpose === 'chat' ? 'Videos cannot be sent in a chat. Send finished work with Deliver files.' : 'Only photos and PDF files can be added here.',
    );
  }
  if (type.kind === 'pdf' && input.purpose !== 'portfolio' && !isPrivate) {
    throw new AppError(httpStatus.BAD_REQUEST, 'PDF files can only be added to a portfolio');
  }
  if (type.kind === 'pdf' && isPrivate) assertPdfOn();
  const max = input.purpose === 'avatar' ? AVATAR_MAX_BYTES : MAX_SIZE_BYTES[isPrivate ? 'attachment' : type.kind];
  if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0 || input.sizeBytes > max) {
    throw new AppError(httpStatus.BAD_REQUEST, `File is too large (max ${Math.floor(max / 1024 / 1024)} MB)`);
  }

  const key = `${userKeyPrefix(userId)}${input.purpose}/${randomUUID()}.${type.ext}`;
  const command = new PutObjectCommand({
    Bucket: process.env.S3_BUCKET,
    Key: key,
    ContentType: input.contentType,
    ContentLength: input.sizeBytes, // signed, so the upload must match the declared size
  });
  const uploadUrl = await getSignedUrl(s3(), command, { expiresIn: PRESIGN_EXPIRES_SECONDS });
  // Noted, so a file that is never sent is removed a day later.
  if (isPrivate) await prisma.pendingUpload.create({ data: { key } });

  return {
    uploadUrl,
    key,
    publicUrl: isPrivate ? null : publicUrlFor(key), // private files are sent by key and have no open address
    kind: type.kind,
    headers: { 'Content-Type': input.contentType },
    expiresIn: PRESIGN_EXPIRES_SECONDS,
  };
};

/**
 * Delete every object in the user's folder (avatar, portfolio, inspiration). Used when an account
 * is deleted. Returns the number of objects removed; throws on S3 errors so the caller can log.
 */
export async function deleteUserObjects(userId: string): Promise<number> {
  const Bucket = process.env.S3_BUCKET;
  if (!Bucket) return 0;
  const Prefix = userKeyPrefix(userId);
  let removed = 0;
  let ContinuationToken: string | undefined;
  do {
    const page = await s3().send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }));
    const keys = (page.Contents ?? []).map((o) => o.Key).filter((k): k is string => !!k && k.startsWith(Prefix));
    if (keys.length) {
      await s3().send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
      removed += keys.length;
    }
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return removed;
}

/**
 * Read one stored object server-side. Returns null when storage is not set up or the object is
 * larger than maxBytes (checked before the body is read).
 */
export async function readStoredObject(key: string, maxBytes: number): Promise<{ bytes: Buffer; contentType: string | null } | null> {
  const Bucket = process.env.S3_BUCKET;
  if (!Bucket) return null;
  const out = await s3().send(new GetObjectCommand({ Bucket, Key: key }));
  if (!out.Body || (out.ContentLength ?? 0) > maxBytes) {
    (out.Body as { destroy?: () => void } | undefined)?.destroy?.();
    return null;
  }
  const bytes = Buffer.from(await out.Body.transformToByteArray());
  if (bytes.byteLength > maxBytes) return null;
  return { bytes, contentType: out.ContentType ?? null };
}

/** Store a file the server made itself. Throws when storage is not set up or refuses it. */
export async function putStoredObject(key: string, bytes: Buffer, contentType: string): Promise<void> {
  const Bucket = process.env.S3_BUCKET;
  if (!Bucket) throw new Error('File storage is not set up');
  await s3().send(new PutObjectCommand({ Bucket, Key: key, Body: bytes, ContentType: contentType }));
}

export const UploadService = { createPresignedUpload, deleteUserObjects, readStoredObject };
