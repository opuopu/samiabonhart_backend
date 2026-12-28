import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { PortfolioService } from './portfolio.service';

const add = catchAsync(async (req, res) => {
  respond(res, await PortfolioService.add(req.user.id, req.body), 'Portfolio item added', httpStatus.CREATED);
});
const updateSort = catchAsync(async (req, res) => {
  respond(res, await PortfolioService.updateSort(req.user.id, req.params.id, req.body.sort), 'Portfolio item updated');
});
const remove = catchAsync(async (req, res) => {
  respond(res, await PortfolioService.remove(req.user.id, req.params.id), 'Portfolio item removed');
});
const listMine = catchAsync(async (req, res) => {
  respond(res, await PortfolioService.listMine(req.user.id), 'Your portfolio');
});
const listForCreator = catchAsync(async (req, res) => {
  respond(res, await PortfolioService.listForCreator(req.user.id, req.params.creatorId), 'Portfolio');
});

export const PortfolioController = { add, updateSort, remove, listMine, listForCreator };
