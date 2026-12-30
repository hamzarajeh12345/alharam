import { normalizeDigits } from "./money";

export function extractPriceAfterLabel(line: string): number | null {
  const normalized = normalizeDigits(line);
  // سعر / أجرة / توصيل are interchangeable, with a leading و/ب/ال (وتوصيل، بالسعر) or a trailing ه/ة (توصيله)
  // and "ب"/"بـ" or = before the number (توصيل بـ5، سعر=5).
  const labeledPrice = /(?:^|[\s:：،,])(?:[وبف])?(?:ال|بال|لل)?(?:(?:سعر|ساعر|صعر|سعير|توصيل|أجر|اجر|اجار)[هة]?|حسابه)\s*(?:[:：=-]\s*)?(?:بـ?\s*)?(?:د(?:\.?\s*أ)?\s*)?(\d+)/u.exec(normalized);
  const ridePrice = /(?:^|[^\p{L}])(?:[وبف])?(?:ال)?(?:راكب(?:ين)?|ركاب|[اأإآ]وردر(?:ين|ات)?)\s*(?:[:：=-]\s*)?(?:بـ?\s*)?(\d{1,3})(?!\d)/u.exec(normalized);
  const currencyLine = normalized.replace(/[^\p{L}\p{N}\s.+]/gu, " ").trim();
  const trailingCurrencyPrice = /(?:^|[^\d])(\d{1,3})\s*(?:ليرة|ليرات|دينار|دنانير|ورقة|ورقات|jd|jod|د\.?\s*[اأ])\s*$/iu.exec(currencyLine);
  const hasRoute = /(?:^|\s)من\s+\S.*\s+(?:(?:لل|ل)\S+|(?:الى|إلى)\s+\S+)/u.test(normalized);
  // A line that is only an amount and a currency ("5 دنانير", "٥ ليرات") is a price on its own.
  const bareCurrencyLine = /^\s*[+]?\s*\d{1,3}\s*(?:ليرة|ليرات|دينار|دنانير|ورقة|ورقات|jd|jod|د\.?\s*[اأ])\s*$/iu.test(currencyLine);
  const match = labeledPrice ?? ridePrice ?? (hasRoute || bareCurrencyLine ? trailingCurrencyPrice : null);
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isSafeInteger(amount) && amount > 0 && amount <= 2_147_483_647
    ? amount
    : null;
}

export function calculateCommissionFils(pricesDinars: number[], commissionPerFiveFils: number): number {
  if (!Number.isSafeInteger(commissionPerFiveFils) || commissionPerFiveFils < 0) {
    throw new Error("The per-five commission must be a non-negative integer.");
  }
  return pricesDinars.reduce((total, priceDinars) => {
    if (!Number.isSafeInteger(priceDinars) || priceDinars <= 0) {
      throw new Error("Prices must be positive whole dinars.");
    }
    return total + commissionUnits(priceDinars) * commissionPerFiveFils;
  }, 0);
}

/** One commission per full five dinars, and at least one: under 10 is 1, 10–14 is 2, 15–19 is 3, and so on. */
export function commissionUnits(priceDinars: number): number {
  return priceDinars > 0 ? Math.max(1, Math.floor(priceDinars / 5)) : 0;
}
