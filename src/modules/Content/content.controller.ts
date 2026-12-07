import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ContentService as S } from './content.service';

const send = (res: Parameters<Parameters<typeof catchAsync>[0]>[1], message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });
const adminId = (res: { locals: Record<string, unknown> }): string => res.locals.adminId as string;

export const ContentController = {
  ideas: catchAsync(async (req, res) =>
    send(res, 'Ideas', await S.listIdeas(typeof req.query.goal === 'string' ? req.query.goal : undefined))),
  perks: catchAsync(async (_req, res) => send(res, 'Perks', await S.listPerks())),
  legal: catchAsync(async (req, res) => send(res, 'Legal page', await S.legalBySlug(req.params.slug))),
};

export const CmsAdminController = {
  ideas: catchAsync(async (_req, res) => send(res, 'Ideas', await S.adminIdeas())),
  createIdea: catchAsync(async (req, res) => send(res, 'Idea created', await S.createIdea(adminId(res), req.body), httpStatus.CREATED)),
  updateIdea: catchAsync(async (req, res) => send(res, 'Idea updated', await S.updateIdea(adminId(res), req.params.id, req.body))),
  deleteIdea: catchAsync(async (req, res) => send(res, 'Idea deleted', await S.deleteIdea(adminId(res), req.params.id))),
  perks: catchAsync(async (_req, res) => send(res, 'Perks', await S.adminPerks())),
  createPerk: catchAsync(async (req, res) => send(res, 'Perk created', await S.createPerk(adminId(res), req.body), httpStatus.CREATED)),
  updatePerk: catchAsync(async (req, res) => send(res, 'Perk updated', await S.updatePerk(adminId(res), req.params.id, req.body))),
  deletePerk: catchAsync(async (req, res) => send(res, 'Perk deleted', await S.deletePerk(adminId(res), req.params.id))),
  legal: catchAsync(async (_req, res) => send(res, 'Legal pages', await S.adminLegal())),
  legalOne: catchAsync(async (req, res) => send(res, 'Legal page', await S.adminLegalBySlug(req.params.slug))),
  createLegal: catchAsync(async (req, res) => send(res, 'Legal page created', await S.createLegal(adminId(res), req.body), httpStatus.CREATED)),
  updateLegal: catchAsync(async (req, res) => send(res, 'Legal page updated', await S.updateLegal(adminId(res), req.params.slug, req.body))),
};
