import { Router } from 'express';
import httpStatus from 'http-status';
import { StudioClientService as S } from './studio.clients.service';
import { answer, answerList, canRead, canWrite } from './studio.http';
import { StudioValidation as V } from './studio.validation';

const router = Router();

router.get('/clients', ...canRead, answerList('Clients', (creatorId, page, req) => S.list(creatorId, page, V.clientList.parse(req.query))));
router.post('/clients', ...canWrite, answer('Client added', (creatorId, req) => S.create(creatorId, V.clientCreate.parse(req.body)), httpStatus.CREATED));
router.post('/clients/import', ...canWrite, answer('Contacts added', (creatorId, req) => S.importContacts(creatorId, V.clientImport.parse(req.body).contacts)));
router.get('/clients/:id', ...canRead, answer('Client', (creatorId, req) => S.get(creatorId, req.params.id)));
router.patch('/clients/:id', ...canWrite, answer('Client saved', (creatorId, req) => S.update(creatorId, req.params.id, V.clientUpdate.parse(req.body))));
router.delete('/clients/:id', ...canWrite, answer('Client removed', (creatorId, req) => S.remove(creatorId, req.params.id)));

export const StudioClientRoutes = router;
