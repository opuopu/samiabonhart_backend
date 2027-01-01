import { Router } from 'express';
import httpStatus from 'http-status';
import { answer, answerList, canRead, canWrite } from './studio.http';
import { StudioProjectService as S } from './studio.projects.service';
import { StudioValidation as V } from './studio.validation';

const router = Router();

router.get('/projects', ...canRead, answerList('Projects', (creatorId, page, req) => S.list(creatorId, page, V.projectList.parse(req.query))));
router.post('/projects', ...canWrite, answer('Project added', (creatorId, req) => S.create(creatorId, V.projectCreate.parse(req.body)), httpStatus.CREATED));
router.get('/projects/:id', ...canRead, answer('Project', (creatorId, req) => S.get(creatorId, req.params.id)));
router.patch('/projects/:id', ...canWrite, answer('Project saved', (creatorId, req) => S.update(creatorId, req.params.id, V.projectUpdate.parse(req.body))));
router.delete('/projects/:id', ...canWrite, answer('Project removed', (creatorId, req) => S.remove(creatorId, req.params.id)));

export const StudioProjectRoutes = router;
