import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import { requireAdminRole as A } from '../Admin/admin.audit';
import { GenreController as C } from './genre.controller';
import { GenreValidation as V } from './genre.validation';

const router = express.Router();
router.get('/', C.list);
export const GenreRoutes = router;

/** Mounted under /admin (after adminOnly). /report comes before /:id. */
const admin = express.Router();
admin.get('/genres', C.listAdmin);
admin.get('/genres/report', C.report);
admin.post('/genres', A, validateRequest(V.create), C.create);
admin.patch('/genres/:id', A, validateRequest(V.update), C.update);
export const GenreAdminRoutes = admin;
