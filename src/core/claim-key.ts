export function numeric(s: string): number | undefined {
  if (
    !/^[+-]?\$?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?%?$/i.test(
      s,
    )
  )
    return undefined;
  const [mantissa, exponent = "0"] = s.replace(/[$,%]/g, "").split(/e/i);
  // Shift before converting: dividing an already-rounded float (8.2/100)
  // invents a mismatch with the literal 0.082.
  const n = Number(
    `${mantissa}e${Number(exponent) - (s.endsWith("%") ? 2 : 0)}`,
  );
  return Number.isFinite(n) ? n : undefined;
}

// Compare decimal claims exactly. Number alone can collapse adjacent large
// integers. Reuse the code check's grammar, then compare digits and scale.
export function claimKey(stated: string, stringLiteral: boolean): string {
  if (stringLiteral || numeric(stated) === undefined) return "text:" + stated;
  const [mantissa, exponent = "0"] = stated.replace(/[$,%+]/g, "").split(/e/i);
  const [integer, fraction = ""] = mantissa.replace("-", "").split(".");
  const digits = (integer + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const significant = digits.replace(/0+$/, "");
  const shift =
    digits.length -
    significant.length -
    fraction.length -
    (stated.endsWith("%") ? 2 : 0);
  return (
    (mantissa.startsWith("-") ? "-" : "") +
    significant +
    "e" +
    (BigInt(exponent) + BigInt(shift))
  );
}
