import { fullFileUrl } from '../Upload/upload.delivery';
import { fileInfo } from './booking.extras';
import { previewPending, TPreviewWork, withoutPreviewWork } from './booking.preview';

const bare = (url: string) => url.split(/[?#]/)[0];

/** Delivered files for an answer. `full`: this person may have the full files. Everybody else gets the previews only. */
export function deliveriesOut<T extends { fileUrl: string; previewUrl: string | null } & TPreviewWork>(rows: T[], full: boolean) {
  // Older rows may hold a preview that is the full file: that address must not go out.
  const files = new Set(rows.map((d) => bare(d.fileUrl)));
  return Promise.all(rows.map(async (d) => ({
    ...withoutPreviewWork(d),
    ...fileInfo(d.fileUrl),
    fileUrl: full ? await fullFileUrl(d.fileUrl) : null,
    previewUrl: d.previewUrl && !files.has(bare(d.previewUrl)) ? d.previewUrl : null,
    /** Its preview is being made. */
    previewPending: !full && previewPending(d),
  })));
}
