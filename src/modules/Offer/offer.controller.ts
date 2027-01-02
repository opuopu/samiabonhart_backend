import httpStatus from 'http-status';
import { upgradeGuard } from '../../lib/upgrade';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { OfferService } from './offer.service';
import { goalHints as goalHintsQuery } from './offer.validation';

const create = upgradeGuard(async (req, res) => {
  respond(res, await OfferService.create(req.user.id, req.body), 'Offer created', httpStatus.CREATED);
});
const update = upgradeGuard(async (req, res) => {
  respond(res, await OfferService.update(req.user.id, req.params.id, req.body), 'Offer updated');
});
const remove = catchAsync(async (req, res) => {
  respond(res, await OfferService.remove(req.user.id, req.params.id), 'Offer removed');
});
const listMine = catchAsync(async (req, res) => {
  respond(res, await OfferService.listMine(req.user.id), 'Your offers');
});
const listForCreator = catchAsync(async (req, res) => {
  respond(res, await OfferService.listForCreator(req.user.id, req.params.creatorId), 'Offers');
});

const goalHints = catchAsync(async (req, res) => {
  respond(res, await OfferService.goalHints(req.user.id, goalHintsQuery.parse(req.query)), 'Goals');
});

export const OfferController = { create, update, remove, listMine, listForCreator, goalHints };
