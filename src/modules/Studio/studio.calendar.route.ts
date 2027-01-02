import { Router } from 'express';
import httpStatus from 'http-status';
import { StudioCalendarService as S } from './studio.calendar.service';
import { answer, canRead, canWrite } from './studio.http';
import { StudioValidation as V } from './studio.validation';

const router = Router();

router.get('/calendar', ...canRead, answer('Calendar', (creatorId, req) => S.calendar(creatorId, V.calendar.parse(req.query))));
router.post('/events', ...canWrite, answer('Event added', (creatorId, req) => S.createEvent(creatorId, V.eventCreate.parse(req.body)), httpStatus.CREATED));
router.get('/events/:id', ...canRead, answer('Event', (creatorId, req) => S.getEvent(creatorId, req.params.id)));
router.patch('/events/:id', ...canWrite, answer('Event saved', (creatorId, req) => S.updateEvent(creatorId, req.params.id, V.eventUpdate.parse(req.body))));
// Also after the plan ended: an old event must not keep a time taken, and a client must get the deposit back.
router.delete('/events/:id', ...canRead, answer('Event removed', (creatorId, req) => S.removeEvent(creatorId, req.params.id)));

export const StudioCalendarRoutes = router;
