import { getBusinessRule } from '../../lib/businessRules';

// Oldest app builds allowed. Older builds show the "Update Makora" screen.
const getMinVersions = async () => {
  const [ios, android] = await Promise.all([
    getBusinessRule<string>('MIN_APP_VERSION_IOS'),
    getBusinessRule<string>('MIN_APP_VERSION_ANDROID'),
  ]);
  return { ios, android };
};

export const AppVersionService = { getMinVersions };
