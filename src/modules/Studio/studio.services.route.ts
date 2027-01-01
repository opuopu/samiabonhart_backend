import { Router } from 'express';
import httpStatus from 'http-status';
import { answer, answerList, canRead, canWrite } from './studio.http';
import { StudioServiceService as S } from './studio.services.service';
import { StudioValidation as V } from './studio.validation';

const router = Router();

router.get('/services', ...canRead, answerList('Services', (creatorId, page) => S.list(creatorId, page)));
router.post('/services', ...canWrite, answer('Service added', (creatorId, req) => S.create(creatorId, V.serviceCreate.parse(req.body)), httpStatus.CREATED));
router.patch('/services/:id', ...canWrite, answer('Service saved', (creatorId, req) => S.update(creatorId, req.params.id, V.serviceUpdate.parse(req.body))));
router.delete('/services/:id', ...canWrite, answer('Service removed', (creatorId, req) => S.remove(creatorId, req.params.id)));

export const StudioServiceRoutes = router;
