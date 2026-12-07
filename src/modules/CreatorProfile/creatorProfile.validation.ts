import { z } from 'zod';
import { PROFILE_STYLES } from './creatorProfile.constant';

const fields = {
  displayName: z.string().trim().min(1).max(60),
  bio: z.string().max(1000),
  city: z.string().trim().max(80),
  skills: z.array(z.string().trim().min(1).max(40)).max(15),
  languages: z.array(z.string().trim().min(1).max(40)).max(10),
  gear: z.array(z.string().trim().min(1).max(60)).max(20),
  travelRadiusMi: z.number().int().min(0).max(100),
  availability: z.record(z.unknown()),
  online: z.boolean(),
  profileStyle: z.enum(PROFILE_STYLES),
};

const create = z.object({ body: z.object(fields).partial().required({ displayName: true }).strict() });
const update = z.object({ body: z.object(fields).partial().strict() });
const online = z.object({ body: z.object({ online: z.boolean() }).strict() });

export const CreatorProfileValidation = { create, update, online };
