import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { AssistantService } from './assistant.service';

export const AssistantController = {
  status: catchAsync(async (req, res) => respond(res, await AssistantService.status(req.user.id), 'Assistant status')),
  send: catchAsync(async (req, res) => respond(res, await AssistantService.send(req.user.id, req.body), 'Assistant reply')),
  conversation: catchAsync(async (req, res) => respond(res, await AssistantService.conversation(req.user.id, req.params.id), 'Conversation')),
  handoff: catchAsync(async (req, res) => respond(res, await AssistantService.handoff(req.user.id, req.body), 'Ticket created', httpStatus.CREATED)),
};
