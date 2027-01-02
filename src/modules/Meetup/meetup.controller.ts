import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { auditCancel } from '../Admin/admin.audit';
import { updateMeetup } from './meetup.edit';
import { joinedMeetups } from './meetup.joined';
import { MeetupService } from './meetup.service';

const create = catchAsync(async (req, res) => {
  respond(res, await MeetupService.createMeetup(req.user.id, req.body), 'Meetup sent for approval', httpStatus.CREATED);
});
const update = catchAsync(async (req, res) => {
  const meetup = await updateMeetup(req.user.id, req.params.id, req.body);
  respond(res, meetup, meetup.approved ? 'Meetup updated' : 'Meetup sent for approval');
});
const list = catchAsync(async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const radiusMi = req.query.radiusMi ? Number(req.query.radiusMi) : undefined;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return respond(res, null, 'lat and lng are required', httpStatus.BAD_REQUEST);
  }
  respond(res, await MeetupService.listMeetups(req.user.id, { lat, lng, radiusMi, anywhere: req.query.anywhere === 'true' }), 'Meetups near you');
});
const mine = catchAsync(async (req, res) => {
  respond(res, await MeetupService.hostedMeetups(req.user.id), 'Meetups you host');
});
const joined = catchAsync(async (req, res) => {
  respond(res, await joinedMeetups(req.user.id), 'Meetups you joined');
});
const get = catchAsync(async (req, res) => {
  respond(res, await MeetupService.getMeetup(req.user.id, req.params.id), 'Meetup');
});
const join = catchAsync(async (req, res) => {
  const out = await MeetupService.rsvp(req.user.id, req.params.id);
  respond(res, out, out.paymentPending ? 'Pay to confirm your seat' : 'You are going', httpStatus.CREATED);
});
const leave = catchAsync(async (req, res) => {
  respond(res, await MeetupService.cancelRsvp(req.user.id, req.params.id), 'You left the meetup');
});
const cancel = catchAsync(async (req, res) => {
  respond(res, await MeetupService.cancelMeetup(req.user.id, req.params.id), 'Meetup cancelled');
});
/** Admin cancel: refunds everyone, written to the audit log (also when a refund fails). */
const adminCancel = catchAsync(async (req, res) => {
  const { id } = req.params;
  const out = await auditCancel(res.locals.adminId, 'MEETUP_CANCEL', `meetup:${id}`, () => MeetupService.cancelMeetup(null, id, new Date(), req.body.reason), req.body.reason);
  respond(res, out, 'Meetup cancelled');
});

export const MeetupController = { create, update, list, mine, joined, get, join, leave, cancel, adminCancel };
