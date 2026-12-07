import { z } from 'zod';
import { UPLOAD_PURPOSE } from './upload.constant';

const presign = z.object({
  body: z.object({
    purpose: z.enum(UPLOAD_PURPOSE),
    contentType: z.string().min(1),
    sizeBytes: z.number().int().positive(),
  }),
});

export const UploadValidation = { presign };
