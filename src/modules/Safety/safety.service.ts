import { getBusinessRule } from '../../lib/businessRules';
import { prisma } from '../../lib/prisma';

/** SAFE-02: the emergency number for a city (by name, else the user's home city), or DEFAULT_EMERGENCY_NUMBER. */
export async function emergencyNumber(userId: string, cityName?: string) {
  let name = cityName?.trim();
  if (!name) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { homeCity: true } });
    name = user?.homeCity?.trim() || undefined;
  }
  if (name) {
    const city = await prisma.city.findFirst({
      where: { name: { equals: name, mode: 'insensitive' }, emergencyNumber: { not: null } },
      select: { name: true, emergencyNumber: true },
    });
    if (city?.emergencyNumber) return { number: city.emergencyNumber, cityName: city.name, source: 'city' as const };
  }
  const fallback = await getBusinessRule<string>('DEFAULT_EMERGENCY_NUMBER').catch(() => '911');
  return { number: String(fallback), cityName: name ?? null, source: 'default' as const };
}
