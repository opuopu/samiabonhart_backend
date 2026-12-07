import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { MeetupChatService } from './meetupChat.service';

const list = catchAsync(async (req, res) => {
  respond(res, await MeetupChatService.listChat(req.params.id, req.user.id), 'Meetup chat');
});
const send = catchAsync(async (req, res) => {
  const r = await MeetupChatService.sendChat(req.params.id, req.user.id, req.body.body);
  respond(res, r, r.sent ? 'Sent' : CONTACT_BLOCKED_MESSAGE, r.sent ? httpStatus.CREATED : httpStatus.UNPROCESSABLE_ENTITY);
});

export const MeetupChatController = { list, send };
