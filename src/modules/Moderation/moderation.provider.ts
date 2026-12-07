import { DetectModerationLabelsCommand, RekognitionClient } from '@aws-sdk/client-rekognition';

export type ModerationLabel = { name: string; parent?: string; confidence: number };

/** Scans one stored image. Returns the labels found (empty = clean). */
export type ModerationProvider = {
  name: string;
  scanImage(input: { key: string; url: string }): Promise<ModerationLabel[]>;
};

const IMAGE_KEY = /\.(jpe?g|png)$/i; // Rekognition reads JPEG and PNG only
const MAX_BYTES = 5 * 1024 * 1024; // Rekognition limit for raw image bytes

export const isScannableImage = (key: string) => IMAGE_KEY.test(key);

/** Rekognition is used only when AWS_REGION and credentials are set. */
export function rekognitionConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const creds = (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) || env.AWS_PROFILE || env.AWS_WEB_IDENTITY_TOKEN_FILE;
  return Boolean(env.AWS_REGION && creds);
}

function rekognitionProvider(): ModerationProvider {
  const client = new RekognitionClient({ region: process.env.AWS_REGION });
  const minConfidence = Number(process.env.MODERATION_MIN_CONFIDENCE) || 80;
  return {
    name: 'rekognition',
    async scanImage({ key, url }) {
      // Plain AWS S3 (no custom endpoint): Rekognition reads the object directly. Otherwise send the bytes.
      let image: { S3Object: { Bucket: string; Name: string } } | { Bytes: Uint8Array };
      if (!process.env.S3_ENDPOINT && process.env.S3_BUCKET) {
        image = { S3Object: { Bucket: process.env.S3_BUCKET, Name: key } };
      } else {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`fetch ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > MAX_BYTES) throw new Error('image too large to scan');
        image = { Bytes: buf };
      }
      const out = await client.send(new DetectModerationLabelsCommand({ Image: image, MinConfidence: minConfidence }));
      return (out.ModerationLabels ?? []).map((l) => ({
        name: l.Name ?? 'Unknown',
        parent: l.ParentName || undefined,
        confidence: Math.round((l.Confidence ?? 0) * 10) / 10,
      }));
    },
  };
}

let override: ModerationProvider | null | undefined;
let cached: ModerationProvider | null | undefined;

/** Tests set a fake provider (or null for "none"). Pass undefined to go back to env detection. */
export function setModerationProvider(p: ModerationProvider | null | undefined) {
  override = p;
  cached = undefined;
}

export function getModerationProvider(): ModerationProvider | null {
  if (override !== undefined) return override;
  if (cached === undefined) cached = rekognitionConfigured() ? rekognitionProvider() : null;
  return cached;
}
