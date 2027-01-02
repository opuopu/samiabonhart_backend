import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { REPORT_REASONS } from './report.constant';
import { ReportService } from './report.service';

const create = catchAsync(async (req, res) => {
  const report = await ReportService.create(req.user.id, req.body);
  // Only what the reporter needs: the urgency note on a report is for staff.
  const data = { id: report.id, status: report.status, reason: report.reason, createdAt: report.createdAt };
  sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'Report received', data });
});
const reasons = catchAsync(async (req, res) => {
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Report reasons', data: REPORT_REASONS });
});

export const ReportController = { create, reasons };
