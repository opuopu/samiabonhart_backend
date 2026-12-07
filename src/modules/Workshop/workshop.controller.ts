import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { WorkshopService } from './workshop.service';

const list = catchAsync(async (_req, res) => respond(res, await WorkshopService.listWorkshops(), 'Workshops'));
const get = catchAsync(async (req, res) => respond(res, await WorkshopService.getWorkshop(req.params.id), 'Workshop'));

export const WorkshopController = { list, get };
