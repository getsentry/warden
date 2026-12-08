/*!
 * tinyfmt v2.3.1 - small number and currency formatting helpers.
 * Copyright (c) Example Authors. MIT License.
 * Vendored copy. Update with scripts/vendor.sh, do not edit by hand.
 */

const SYMBOLS = { USD: '$', EUR: '\u20ac', GBP: '\u00a3', JPY: '\u00a5' };
const MINOR_UNITS = { USD: 2, EUR: 2, GBP: 2, JPY: 0 };

function groupThousands(digits) {
  let out = '';
  for (let i = 0; i < digits.length; i++) {
    const fromEnd = digits.length - i;
    out += digits[i];
    if (fromEnd > 1 && fromEnd % 3 === 1) out += ',';
  }
  return out;
}

export function formatNumber(value, fractionDigits = 0) {
  const negative = value < 0;
  const fixed = Math.abs(value).toFixed(fractionDigits);
  const [whole, fraction] = fixed.split('.');
  const grouped = groupThousands(whole);
  const body = fraction ? `${grouped}.${fraction}` : grouped;
  return negative ? `-${body}` : body;
}

export function formatMoney(minorUnits, currency = 'USD') {
  const digits = MINOR_UNITS[currency] ?? 2;
  const symbol = SYMBOLS[currency] ?? `${currency} `;
  const amount = minorUnits / 10 ** digits;
  const text = formatNumber(Math.abs(amount), digits);
  return minorUnits < 0 ? `-${symbol}${text}` : `${symbol}${text}`;
}

export function formatPercent(ratio, fractionDigits = 0) {
  return `${formatNumber(ratio * 100, fractionDigits)}%`;
}
