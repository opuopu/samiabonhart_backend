import { Response } from 'express';
import httpStatus from 'http-status';
import sendResponse from './sendResponse';

/** Shortcut for the standard success envelope. */
export const respond = <T>(res: Response, data: T, message: string, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });
