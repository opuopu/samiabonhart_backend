import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { PublicService } from './public.service';

const creator = catchAsync(async (req, res) =>
  respond(res, await PublicService.getCreator(req.params.handle), 'Creator'));
const cities = catchAsync(async (_req, res) => respond(res, await PublicService.listCities(), 'Cities'));
const city = catchAsync(async (req, res) => respond(res, await PublicService.getCity(req.params.slug), 'City'));
const sitemap = catchAsync(async (_req, res) => respond(res, await PublicService.sitemap(), 'Sitemap'));

export const PublicController = { creator, cities, city, sitemap };
