import httpStatus from 'http-status';
import { z } from 'zod';
import { notificationPrefsSchema } from '../../lib/notificationPrefs';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as S from './notification.service';

const listQuery = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const ok = <T>(data: T) => ({ statusCode: httpStatus.OK, success: true, data });

export const NotificationController = {
  list: catchAsync(async (req, res) => {
    sendResponse(res, ok(await S.list(req.user.id, listQuery.parse(req.query))));
  }),
  read: catchAsync(async (req, res) => {
    sendResponse(res, ok(await S.markRead(req.user.id, req.params.id)));
  }),
  readAll: catchAsync(async (req, res) => {
    sendResponse(res, ok(await S.markAllRead(req.user.id)));
  }),
  getPrefs: catchAsync(async (req, res) => {
    sendResponse(res, ok(await S.getPrefs(req.user.id)));
  }),
  setPrefs: catchAsync(async (req, res) => {
    sendResponse(res, ok(await S.setPrefs(req.user.id, notificationPrefsSchema.parse(req.body))));
  }),
};
