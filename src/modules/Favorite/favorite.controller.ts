import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { FavoriteService } from './favorite.service';

const add = catchAsync(async (req, res) => {
  respond(res, await FavoriteService.add(req.user.id, req.params.creatorId), 'Added to favorites', httpStatus.CREATED);
});
const remove = catchAsync(async (req, res) => {
  respond(res, await FavoriteService.remove(req.user.id, req.params.creatorId), 'Removed from favorites');
});
const list = catchAsync(async (req, res) => {
  respond(res, await FavoriteService.list(req.user.id), 'Favorites');
});

export const FavoriteController = { add, remove, list };
