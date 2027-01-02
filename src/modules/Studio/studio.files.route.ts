import { Router } from 'express';
import httpStatus from 'http-status';
import { StudioFileService as S } from './studio.files.service';
import { answer, answerList, canRead, canWrite } from './studio.http';
import { StudioValidation as V } from './studio.validation';

const router = Router();

router.post('/files/presign', ...canWrite, answer('Upload link', (creatorId, req) => S.presign(creatorId, V.filePresign.parse(req.body)), httpStatus.CREATED));
// Large files: start, send the parts, ask for the missing ones after a stop, then complete. DELETE cancels.
router.post('/files/multipart', ...canWrite, answer('Upload started', (creatorId, req) => S.startMultipart(creatorId, V.filePresign.parse(req.body)), httpStatus.CREATED));
router.get('/files/:id/parts', ...canWrite, answer('Missing parts', (creatorId, req) => S.missingParts(creatorId, req.params.id)));
router.post('/files/:id/complete', ...canWrite, answer('File saved', (creatorId, req) => S.complete(creatorId, req.params.id)));
router.get('/files', ...canRead, answerList('Files', (creatorId, page, req) => S.list(creatorId, page, V.fileList.parse(req.query))));
router.get('/files/:id', ...canRead, answer('File', (creatorId, req) => S.one(creatorId, req.params.id)));
router.get('/files/:id/url', ...canRead, answer('File link', (creatorId, req) => S.url(creatorId, req.params.id)));
router.delete('/files/:id', ...canWrite, answer('File deleted', (creatorId, req) => S.remove(creatorId, req.params.id)));

export const StudioFileRoutes = router;
