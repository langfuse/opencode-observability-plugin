const TRUNCATION_MARKER_PREFIX =
  "[...input truncated by opencode-observability-plugin: +";
const TRUNCATION_MARKER_SUFFIX = " bytes cut]";

export const limitObservationInput = (
  value: string,
  limitBytes: number | undefined,
) => {
  if (limitBytes === undefined || limitBytes < 0) {
    return value;
  }

  if (limitBytes === 0) {
    return undefined;
  }

  const originalBytes = Buffer.byteLength(value, "utf8");
  if (originalBytes <= limitBytes) {
    return value;
  }

  const maxMarkerBytes =
    Buffer.byteLength(TRUNCATION_MARKER_PREFIX, "utf8") +
    String(originalBytes).length +
    Buffer.byteLength(TRUNCATION_MARKER_SUFFIX, "utf8");
  if (maxMarkerBytes >= limitBytes) {
    return takeUtf8Prefix(
      `${TRUNCATION_MARKER_PREFIX}${String(originalBytes)}${TRUNCATION_MARKER_SUFFIX}`,
      limitBytes,
    ).text;
  }

  let prefix = takeUtf8Prefix(value, limitBytes - maxMarkerBytes);
  for (;;) {
    const marker = `${TRUNCATION_MARKER_PREFIX}${String(originalBytes - prefix.bytes)}${TRUNCATION_MARKER_SUFFIX}`;
    const markerBytes = Buffer.byteLength(marker, "utf8");
    const prefixBudget = limitBytes - markerBytes;

    if (prefix.bytes > prefixBudget) {
      if (prefix.bytes === 0) {
        return takeUtf8Prefix(marker, limitBytes).text;
      }
      prefix = takeUtf8Prefix(value, prefixBudget);
      continue;
    }

    if (prefix.bytes === prefixBudget) {
      return `${prefix.text}${marker}`;
    }

    const grown = takeUtf8Prefix(value, prefixBudget);
    if (grown.bytes <= prefix.bytes) {
      return `${prefix.text}${marker}`;
    }
    prefix = grown;
  }
};

export const resolveInputLimitBytes = (input: {
  option?: number;
  env?: string;
}) => {
  if (input.option !== undefined) {
    return input.option;
  }

  if (input.env === undefined || input.env.trim() === "") {
    return undefined;
  }

  const parsed = Number(input.env);
  return Number.isInteger(parsed) ? parsed : undefined;
};

const takeUtf8Prefix = (value: string, maxBytes: number) => {
  let bytes = 0;
  let text = "";

  for (const char of value) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) {
      break;
    }
    text += char;
    bytes += size;
  }

  return { text, bytes };
};
