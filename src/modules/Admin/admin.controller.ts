import { Request, Response } from 'express';
import httpStatus from 'http-status';
import { pageMeta, parsePage } from '../../lib/pagination';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { listOffAppSigns } from './admin.offApp';
import { AdminOffers } from './admin.offers';
import { AdminSuspension } from './admin.suspension';
import { AdminService } from './admin.service';

const adminId = (res: Response): string => res.locals.adminId;
const ok = (res: Response, message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });

/** Paginated list handler. */
const list = (message: string, fn: (p: ReturnType<typeof parsePage>, q: Request['query']) => Promise<{ rows: unknown[]; total: number }>) =>
  catchAsync(async (req, res) => {
    const p = parsePage(req.query);
    const { rows, total } = await fn(p, req.query);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data: rows, meta: pageMeta(p, total) });
  });

const act = (message: string, fn: (req: Request, res: Response) => Promise<unknown>, statusCode: number = httpStatus.OK) =>
  catchAsync(async (req, res) => ok(res, message, await fn(req, res), statusCode));

export const AdminController = {
  overview: act('Overview', () => AdminService.overview()),
  listUsers: list('Users', (p, q) => AdminService.listUsers(p, q)),
  userDetail: act('User', (req) => AdminService.userDetail(req.params.id)),
  addStrike: act('Strike issued', (req, res) => AdminService.addStrike(adminId(res), req.params.id, req.body.reason, req.body.level), httpStatus.CREATED),
  suspendUser: act('Account suspended', (req, res) => AdminSuspension.suspend(adminId(res), req.params.id, req.body.reason)),
  restoreUser: act('Account restored', (req, res) => AdminSuspension.restore(adminId(res), req.params.id)),
  listVerifications: list('Verification queue', (p) => AdminService.listVerifications(p)),
  decideVerification: act('Decision saved', (req, res) => AdminService.decideVerification(adminId(res), req.params.creatorId, req.body.decision, req.body.reason)),
  setFeatured: act('Featured updated', (req, res) => AdminService.setFeatured(adminId(res), req.params.id, req.body.featured)),
  grantPlus: act('Plus granted', (req, res) => AdminService.grantPlus(adminId(res), req.params.id, req.body.days ?? 365)),
  revokePlus: act('Free Plus ended', (req, res) => AdminService.revokePlus(adminId(res), req.params.id)),
  listBookings: list('Bookings', (p, q) => AdminService.listBookings(p, q)),
  bookingDetail: act('Booking', (req) => AdminService.bookingDetail(req.params.id)),
  unlockCheckIn: act('Check-in unlocked', (req, res) => AdminService.unlockCheckIn(adminId(res), req.params.id)),
  listDisputes: list('Disputes', (p) => AdminService.listDisputes(p)),
  resolveDispute: act('Dispute resolved', (req, res) => AdminService.resolveDispute(adminId(res), req.params.id, req.body)),
  listOffAppSigns: list('Off-app signs', (p) => listOffAppSigns(p)),
  listReports: list('Reports', (p, q) => AdminService.listReports(p, q)),
  updateReport: act('Report updated', (req, res) => AdminService.updateReport(adminId(res), req.params.id, req.body.status, req.body.strikeReason)),
  listStrikes: list('Strikes', (p, q) => AdminService.listStrikes(p, q)),
  listMeetups: list('Meetups', (p, q) => AdminService.listMeetups(p, q)),
  listWorkshops: list('Workshops', (p, q) => AdminService.listWorkshops(p, q)),
  setMeetupApproval: act('Meetup updated', (req, res) => AdminService.setMeetupApproval(adminId(res), req.params.id, req.body.approved)),
  listOffers: list('Offers', (p, q) => AdminOffers.list(p, q)),
  hideOffer: act('Offer hidden', (req, res) => AdminOffers.hide(adminId(res), req.params.id, req.body.reason)),
  unhideOffer: act('Offer shown again', (req, res) => AdminOffers.unhide(adminId(res), req.params.id)),
  removeOffer: act('Offer removed', (req, res) => AdminOffers.remove(adminId(res), req.params.id)),
  listPayouts: list('Payouts', (p, q) => AdminService.listPayouts(p, q)),
  listPromos: list('Promo codes', (p) => AdminService.listPromos(p)),
  createPromo: act('Promo created', (req, res) => AdminService.createPromo(adminId(res), req.body), httpStatus.CREATED),
  updatePromo: act('Promo updated', (req, res) => AdminService.updatePromo(adminId(res), req.params.id, req.body)),
  deletePromo: act('Promo deleted', (req, res) => AdminService.deletePromo(adminId(res), req.params.id)),
  listRules: act('Business rules', () => AdminService.listRules()),
  setRule: act('Rule saved', (req, res) => AdminService.setRule(adminId(res), req.params.key, req.body.value, req.body.note)),
  listCities: act('Cities', () => AdminService.listCities()),
  createCity: act('City created', (req, res) => AdminService.createCity(adminId(res), req.body), httpStatus.CREATED),
  updateCity: act('City updated', (req, res) => AdminService.updateCity(adminId(res), req.params.id, req.body)),
  listAudit: list('Audit log', (p, q) => AdminService.listAudit(p, q)),
  listLeftCreators: list('Creators who left', (p) => AdminService.listLeftCreators(p)),
};
