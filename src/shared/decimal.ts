/** Packed numbers, as DECIMAL in SQL and decimal(9,2) in C store them: a digit in every half byte, and the sign */

export interface DecimalFormat {
  digits: number;
  /** Digits behind the decimal point */
  positions: number;
}

const NUMBER = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d{1,3}))?d?\s*$/i;

export function is_number(text: string): boolean {
  return NUMBER.test(text) && /^[^e]*\d/i.test(text);
}

/** The debugger shows all digits: 0000012.34 is a decimal(9,2). Undefined for all other numbers. */
export function decimal_format(shown: string): DecimalFormat | undefined {
  const [, before = "", behind = ""] = /^\s*-?(\d*)\.(\d*)\s*$/.exec(shown) ?? [];
  const digits = before.length + behind.length;
  return digits > 0 && digits <= 63 ? { digits, positions: behind.length } : undefined;
}

export function packed_bytes({ digits }: DecimalFormat): number {
  return Math.floor(digits / 2) + 1;
}

/** The bytes of a number in hexadecimal. Fails if it doesn't fit, nothing is rounded. */
export function packed(value: string, format: DecimalFormat): string {
  const [, sign, before, behind = "", exponent = "0"] = is_number(value) && NUMBER.exec(value) || [];
  if (before === undefined)
    throw new Error(`${value} is no number`);
  const whole = format.digits - format.positions;
  // Move the decimal point
  const all = before + behind;
  const point = before.length + Number(exponent);
  const left = all.slice(0, Math.max(point, 0)).padEnd(point, "0").replace(/^0+/, "");
  const right = ("0".repeat(Math.max(-point, 0)) + all.slice(Math.max(point, 0))).replace(/0+$/, "");
  if (left.length > whole)
    throw new Error(`The value is too large, it can have ${whole} digits before the decimal point`);
  if (right.length > format.positions)
    throw new Error(`The value can only have ${format.positions} digits behind the decimal point`);
  const digits = left + right.padEnd(format.positions, "0");
  return digits.padStart(packed_bytes(format) * 2 - 1, "0") + (sign === "-" && /[1-9]/.test(digits) ? "D" : "F");
}

/** Are these the same number? There are several signs: A, C, E and F are positive, B and D negative */
export function is_same_packed(a: string, b: string): boolean {
  const normal = (bytes: string) => bytes.slice(0, -1) + (/[BD]$/i.test(bytes) ? "D" : /[ACEF]$/i.test(bytes) ? "F" : "?");
  return a.length > 0 && normal(a) === normal(b);
}
