import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { listMessagesQuery } from './message.validation';
import * as MessageService from './message.service';

const send = catchAsync(async (req, res) => {
  const result = await MessageService.sendMessage(req.params.bookingId, req.user.id, req.body.body);
  if (!result.sent) {
    return sendResponse(res, {
      statusCode: httpStatus.UNPROCESSABLE_ENTITY,
      success: false,
      message: result.notice,
      data: { reasons: result.reasons },
    });
  }
  sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'Message sent', data: result.message });
});

const list = catchAsync(async (req, res) => {
  const q = listMessagesQuery.parse(req.query);
  const data = await MessageService.listMessages(req.params.bookingId, req.user.id, q);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, data });
});

const read = catchAsync(async (req, res) => {
  const data = await MessageService.markThreadRead(req.params.bookingId, req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, data });
});

const inbox = catchAsync(async (req, res) => {
  const data = await MessageService.listInbox(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, data });
});

export const MessageController = { send, list, read, inbox };
