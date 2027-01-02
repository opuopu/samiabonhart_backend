import type { Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { upgradeGuard } from '../../lib/upgrade';
import sendResponse from '../../utils/sendResponse';
import { listMessagesQuery } from './message.validation';
import * as MessageService from './message.service';
import { translateMessage } from './message.translate';

const sendResult = (res: Response, result: Awaited<ReturnType<typeof MessageService.sendConversationMessage>>) => {
  if (!result.sent) {
    return sendResponse(res, {
      statusCode: httpStatus.UNPROCESSABLE_ENTITY, success: false, message: result.notice, data: { reasons: result.reasons },
    });
  }
  sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'Message sent', data: result.message });
};

const send = catchAsync(async (req, res) => {
  const result = await MessageService.sendMessage(req.params.bookingId, req.user.id, req.body.body, req.body.attachments);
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

const startConversation = catchAsync(async (req, res) => {
  const data = await MessageService.startConversation(req.user.id, req.body.creatorId);
  sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'Conversation ready', data });
});
const listConversations = catchAsync(async (req, res) => {
  const data = await MessageService.listConversations(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, data });
});
const listConversationMessages = catchAsync(async (req, res) => {
  const q = listMessagesQuery.parse(req.query);
  const data = await MessageService.listConversationMessages(req.params.id, req.user.id, q);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, data });
});
const sendConversationMessage = catchAsync(async (req, res) => {
  sendResult(res, await MessageService.sendConversationMessage(req.params.id, req.user.id, req.body.body, req.body.attachments));
});
const readConversation = catchAsync(async (req, res) => {
  const data = await MessageService.markConversationRead(req.params.id, req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, data });
});

/** Plus: first message to a creator before booking. 402 { upgrade: true } for free clients. */
const messageAhead = upgradeGuard(async (req, res) => {
  const result = await MessageService.messageAhead(req.user.id, req.body.creatorId, req.body.text);
  if (!result.sent) {
    return sendResponse(res, {
      statusCode: httpStatus.UNPROCESSABLE_ENTITY, success: false, message: result.notice, data: { reasons: result.reasons },
    });
  }
  sendResponse(res, {
    statusCode: httpStatus.CREATED, success: true, message: 'Message sent',
    data: { conversationId: result.conversationId, message: result.message },
  });
});

const translate = catchAsync(async (req, res) => {
  const data = await translateMessage(req.params.id, req.user.id, { target: req.body?.target, acceptLanguage: req.get('accept-language') });
  sendResponse(res, { statusCode: httpStatus.OK, success: true, data });
});

export const MessageController = {
  messageAhead, translate, send, list, read, inbox, startConversation, listConversations, listConversationMessages, sendConversationMessage, readConversation,
};
