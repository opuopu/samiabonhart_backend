import httpStatus from 'http-status';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { PlacesService } from './places.service';

const autocompleteQuery = z.object({
  input: z.string().trim().min(1).max(100),
  sessionToken: z.string().max(100).optional(),
});
const detailsQuery = z.object({
  placeId: z.string().min(1).max(300),
  sessionToken: z.string().max(100).optional(),
});

const autocomplete = catchAsync(async (req, res) => {
  const q = autocompleteQuery.parse(req.query);
  const data = await PlacesService.autocomplete(q.input, q.sessionToken);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Places retrieved', data });
});

const details = catchAsync(async (req, res) => {
  const q = detailsQuery.parse(req.query);
  const data = await PlacesService.details(q.placeId, q.sessionToken);
  if (!data) throw new AppError(httpStatus.NOT_FOUND, 'Place not found');
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Place retrieved', data });
});

export const PlacesController = { autocomplete, details };
