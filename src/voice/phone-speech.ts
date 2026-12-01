const digitNames = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"] as const;

const formatted = /(?<![\w@.+-])(\+?1[ .-]?)?(\(\d{3}\)[ .-]*\d{3}[ .-]+\d{4}|\d{3}[ ,.-]+\d{3}[ ,.-]+\d{4}|\d \d \d,\s*\d \d \d,\s*\d \d \d \d)(?![\w@+]|[.-]\w)/g;
const labeled = /\b((?:callback|phone|mobile|telephone|your|my) number(?: (?:is|was|as))?[ :]+)(\+?1)?(\d{10})(?![\w@+]|[.-]\w)/gi;

function speakNumber(prefix: string | undefined, number: string): string {
  const digits = [...number.replace(/\D/g, "")].map(digit => digitNames[Number(digit)]);
  const groups = [digits.slice(0, 3), digits.slice(3, 6), digits.slice(6)];
  const countryCode = prefix ? (prefix.startsWith("+") ? "plus one, " : "one, ") : "";
  return countryCode + groups.map(group => group.join(" ")).join(", ");
}

/** Spell out formatted North American phone numbers before synthesis. */
export function phoneNumbersForSpeech(text: string): string {
  return text.replace(formatted, (_match, prefix: string | undefined, number: string) => speakNumber(prefix, number))
    .replace(labeled, (_match, label: string, prefix: string | undefined, number: string) => label + speakNumber(prefix, number));
}
