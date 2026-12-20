import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { GenreService } from './genre.service';

export const GenreController = {
  list: catchAsync(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    respond(res, await GenreService.listPublic(), 'Genres');
  }),
  listAdmin: catchAsync(async (_req, res) => respond(res, await GenreService.listAdmin(), 'Genres')),
  report: catchAsync(async (_req, res) => respond(res, await GenreService.report(), 'Genre report')),
  create: catchAsync(async (req, res) => {
    const { created, row } = await GenreService.create(res.locals.adminId, req.body);
    respond(res, row, created ? 'Genre added' : 'Genre put back', created ? httpStatus.CREATED : httpStatus.OK);
  }),
  update: catchAsync(async (req, res) => respond(res, await GenreService.update(res.locals.adminId, req.params.id, req.body), 'Genre updated')),
};
