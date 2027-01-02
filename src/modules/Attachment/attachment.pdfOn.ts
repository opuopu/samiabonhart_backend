import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { isScannerConfigured } from '../../lib/clamd';

/** In production a PDF needs the virus scanner. Without one it would wait for its check for ever. */
export const canSendPdf = () => isScannerConfigured() || process.env.NODE_ENV !== 'production';

export function assertPdfOn() {
  if (!canSendPdf()) throw codedError(httpStatus.CONFLICT, 'PDF files cannot be sent yet. Send a photo instead.', 'ATTACH_PDF_OFF');
}
