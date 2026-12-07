/** Calendar day "YYYY-MM-DD" of a stored date (dates are saved as UTC midnight of the picked day). */
export const dayKey = (date: Date | string) => new Date(date).toISOString().slice(0, 10);

/**
 * Today's calendar day "YYYY-MM-DD" for future-date checks. Uses India time — the later of the
 * business's two time zones (IST / UAE) — so a user picking their own "today" is never rejected.
 */
export const todayKey = () =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
