import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { auditCancel } from '../Admin/admin.audit';
import { WorkshopService as S } from './workshop.service';

const list = catchAsync(async (req, res) =>
  respond(res, await S.listWorkshops(req.user.id, { near: req.query.near === '1' || req.query.near === 'true' }), 'Workshops'),
);
const get = catchAsync(async (req, res) => respond(res, await S.getWorkshop(req.user.id, req.params.id), 'Workshop'));
const mine = catchAsync(async (req, res) => respond(res, await S.myEnrolments(req.user.id), 'My enrolments'));
const hosting = catchAsync(async (req, res) => respond(res, await S.hostedWorkshops(req.user.id), 'Workshops you host'));
const create = catchAsync(async (req, res) =>
  respond(res, await S.createWorkshop(req.user.id, req.body), 'Workshop created', httpStatus.CREATED),
);
const update = catchAsync(async (req, res) => respond(res, await S.updateWorkshop(req.user.id, req.params.id, req.body), 'Workshop updated'));
const cancel = catchAsync(async (req, res) => respond(res, await S.cancelWorkshop(req.user.id, req.params.id), 'Workshop cancelled'));
const enrol = catchAsync(async (req, res) => {
  const out = await S.enrol(req.user.id, req.params.id);
  respond(res, out, out.paymentPending ? 'Pay to confirm your seat' : 'You are enrolled', httpStatus.CREATED);
});
const leave = catchAsync(async (req, res) => respond(res, await S.leave(req.user.id, req.params.id), 'Enrolment cancelled'));
/** Admin cancel: refunds everyone, written to the audit log (also when a refund fails). */
const adminCancel = catchAsync(async (req, res) => {
  const { id } = req.params;
  const out = await auditCancel(res.locals.adminId, 'WORKSHOP_CANCEL', `workshop:${id}`, () => S.cancelWorkshop(null, id, new Date(), req.body.reason), req.body.reason);
  respond(res, out, 'Workshop cancelled');
});

export const WorkshopController = { list, get, mine, hosting, create, update, cancel, enrol, leave, adminCancel };
