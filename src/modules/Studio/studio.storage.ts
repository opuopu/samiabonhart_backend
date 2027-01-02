import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { s3 } from '../Upload/upload.service';

// Private Studio files (ADR-0026). Never served by /media: only short signed links.

export const STUDIO_LINK_SECONDS = 300;

/** Every private Studio object of a creator lives under this folder. */
export const studioKeyPrefix = (creatorId: string) => `studio/${creatorId}/`;

/** The signed PDF of a contract and the copy that was sent. */
export const contractFolder = (creatorId: string, contractId: string) => `${studioKeyPrefix(creatorId)}contracts/${contractId}/`;

/** Store a file we made ourselves. Throws when storage is not set up or refuses it. */
export async function putStudioObject(key: string, bytes: Buffer, mime: string): Promise<void> {
  const Bucket = process.env.S3_BUCKET;
  if (!Bucket) throw new Error('File storage is not set up');
  await s3().send(new PutObjectCommand({ Bucket, Key: key, Body: bytes, ContentType: mime }));
}

/** Short signed link that downloads the file under a readable name. */
export async function studioReadUrl(key: string, fileName: string): Promise<{ url: string; expiresIn: number }> {
  const Bucket = process.env.S3_BUCKET;
  if (!Bucket) throw new Error('File storage is not set up');
  const plain = fileName.replace(/[^\w.\- ]+/g, '_');
  const utf8 = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const command = new GetObjectCommand({ Bucket, Key: key, ResponseContentDisposition: `attachment; filename="${plain}"; filename*=UTF-8''${utf8}` });
  return { url: await getSignedUrl(s3(), command, { expiresIn: STUDIO_LINK_SECONDS }), expiresIn: STUDIO_LINK_SECONDS };
}
