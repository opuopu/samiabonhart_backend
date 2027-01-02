/** "$5" or "$7.50": an amount in a notification, written as the app writes it. */
export const moneyText = (cents: number): string => `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

/** "$50.00": always with cents, where two amounts stand next to each other. */
export const moneyExact = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
