import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { MeetupService } from './meetup.service';

const create = catchAsync(async (req, res) => {
  respond(res, await MeetupService.createMeetup(req.user.id, req.body), 'Meetup sent for approval', httpStatus.CREATED);
});
const list = catchAsync(async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const radiusMi = req.query.radiusMi ? Number(req.query.radiusMi) : undefined;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return respond(res, null, 'lat and lng are required', httpStatus.BAD_REQUEST);
  }
  respond(res, await MeetupService.listMeetups(req.user.id, { lat, lng, radiusMi }), 'Meetups near you');
});
const get = catchAsync(async (req, res) => {
  respond(res, await MeetupService.getMeetup(req.user.id, req.params.id), 'Meetup');
});
const join = catchAsync(async (req, res) => {
  respond(res, await MeetupService.rsvp(req.user.id, req.params.id), 'You are going', httpStatus.CREATED);
});
const leave = catchAsync(async (req, res) => {
  respond(res, await MeetupService.cancelRsvp(req.user.id, req.params.id), 'RSVP removed');
});

export const MeetupController = { create, list, get, join, leave };
