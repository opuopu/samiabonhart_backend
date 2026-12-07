import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import { CmsAdminController as A, ContentController as C } from './content.controller';
import * as V from './content.validation';

/** Public read routes: /content/ideas, /content/perks, /content/legal/:slug */
const router = express.Router();
router.get('/ideas', C.ideas);
router.get('/perks', C.perks);
router.get('/legal/:slug', C.legal);
export const ContentRoutes = router;

/** Admin CRUD, mounted at /admin/cms behind adminOnly + requireAdminRole. */
export const CmsAdminRoutes = express.Router();
CmsAdminRoutes.get('/ideas', A.ideas);
CmsAdminRoutes.post('/ideas', validateRequest(V.ideaCreate), A.createIdea);
CmsAdminRoutes.patch('/ideas/:id', validateRequest(V.ideaUpdate), A.updateIdea);
CmsAdminRoutes.delete('/ideas/:id', A.deleteIdea);
CmsAdminRoutes.get('/perks', A.perks);
CmsAdminRoutes.post('/perks', validateRequest(V.perkCreate), A.createPerk);
CmsAdminRoutes.patch('/perks/:id', validateRequest(V.perkUpdate), A.updatePerk);
CmsAdminRoutes.delete('/perks/:id', A.deletePerk);
CmsAdminRoutes.get('/legal', A.legal);
CmsAdminRoutes.post('/legal', validateRequest(V.legalCreate), A.createLegal);
CmsAdminRoutes.get('/legal/:slug', A.legalOne);
CmsAdminRoutes.patch('/legal/:slug', validateRequest(V.legalUpdate), A.updateLegal);
