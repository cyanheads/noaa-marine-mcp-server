/**
 * @fileoverview CO-OPS station disclaimer HTML-to-plain-text normalization and tidal datum epoch
 * filtering. Uses a single-pass linear character scanner with bounded per-index state memoization
 * and single-pass entity decoding.
 * @module services/coops/station-disclaimers
 */

/** Base URL for resolving relative `<a href>` targets in CO-OPS station disclaimers. */
const NOAA_TIDES_BASE = 'https://tidesandcurrents.noaa.gov/';

/**
 * The six tidal datums accepted by `noaa_marine_get_water_level` and
 * `noaa_marine_get_monthly_means`. Non-tidal planes (`NAVD`, `STND`, `IGLD`, `LWD`, `CRD`) are
 * excluded even when station metadata carries a tidal `datums.epoch`.
 */
export const TIDAL_DATUMS: ReadonlySet<string> = new Set([
  'MLLW',
  'MLW',
  'MSL',
  'MTL',
  'MHW',
  'MHHW',
]);

/**
 * Returns the trimmed tidal datum epoch (e.g. `"1983-2001"`) only when `datum` is one of the six
 * tidal datums in {@link TIDAL_DATUMS} and `epoch` is non-empty.
 */
export function extractDatumEpoch(
  epoch: string | null | undefined,
  datum: string,
): string | undefined {
  if (!TIDAL_DATUMS.has(datum) || typeof epoch !== 'string') return undefined;
  const trimmed = epoch.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Named HTML entities mapped via `Map` to avoid prototype lookups on untrusted input. */
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
  ['ensp', ' '],
  ['emsp', ' '],
  ['thinsp', ' '],
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['hellip', '\u2026'],
  ['copy', '\u00A9'],
  ['reg', '\u00AE'],
  ['trade', '\u2122'],
  ['deg', '\u00B0'],
  ['plusmn', '\u00B1'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['ldquo', '\u201C'],
  ['rdquo', '\u201D'],
  ['middot', '\u00B7'],
  ['bull', '\u2022'],
  ['times', '\u00D7'],
  ['divide', '\u00F7'],
  ['minus', '\u2212'],
  ['sect', '\u00A7'],
  ['para', '\u00B6'],
  ['laquo', '\u00AB'],
  ['raquo', '\u00BB'],
]);

/** Elements whose opening or closing tags act as word separators when stripped. */
const BLOCK_BREAK_TAGS: ReadonlySet<string> = new Set([
  'blockquote',
  'br',
  'dd',
  'div',
  'dt',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'p',
  'td',
  'th',
  'tr',
]);

/** Maximum characters inspected after `&` when matching an entity reference. */
const MAX_ENTITY_BODY_LEN = 16;

/** Lazy memoization kicks in only after an unclosed tag scan crosses this length. */
const MEMO_SCAN_THRESHOLD = 64;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function hexDigitValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function isAsciiWhitespace(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 12 ||
    code === 11 ||
    code === 160
  );
}

/** Collapses runs of whitespace (including NBSP) to single spaces and trims both ends in O(n). */
function collapseWhitespace(text: string): string {
  const len = text.length;
  const parts: string[] = [];
  let start = -1;
  let needSpace = false;

  for (let i = 0; i < len; i += 1) {
    if (isAsciiWhitespace(text.charCodeAt(i))) {
      if (start !== -1) {
        if (needSpace) parts.push(' ');
        parts.push(text.slice(start, i));
        start = -1;
        needSpace = true;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    if (needSpace) parts.push(' ');
    parts.push(text.slice(start));
  }
  return parts.join('');
}

/**
 * Attempts to decode one HTML character reference starting at `ampPos` (`input[ampPos] === '&'`).
 * Bounded to {@link MAX_ENTITY_BODY_LEN} characters; never re-scans decoded output.
 */
function tryDecodeEntity(
  input: string,
  ampPos: number,
  limit: number,
): { nextIndex: number; value: string } | null {
  const maxEnd = Math.min(limit, ampPos + 1 + MAX_ENTITY_BODY_LEN);
  let semi = -1;
  for (let k = ampPos + 1; k < maxEnd; k += 1) {
    const ch = input.charCodeAt(k);
    if (ch === 59 /* ; */) {
      semi = k;
      break;
    }
    if (!isAsciiLetter(ch) && !isAsciiDigit(ch) && !((k === ampPos + 1 && ch === 35) /* # */)) {
      return null;
    }
  }
  if (semi <= ampPos + 1) return null;

  const body = input.slice(ampPos + 1, semi);
  if (body.charCodeAt(0) === 35 /* # */) {
    if (body.length < 2) return null;
    const second = body.charCodeAt(1);
    let codePoint = 0;
    if (second === 120 /* x */ || second === 88 /* X */) {
      if (body.length < 3) return null;
      for (let i = 2; i < body.length; i += 1) {
        const digit = hexDigitValue(body.charCodeAt(i));
        if (digit === -1) return null;
        codePoint = codePoint * 16 + digit;
        if (codePoint > 0x10ffff) return null;
      }
    } else {
      for (let i = 1; i < body.length; i += 1) {
        const ch = body.charCodeAt(i);
        if (!isAsciiDigit(ch)) return null;
        codePoint = codePoint * 10 + (ch - 48);
        if (codePoint > 0x10ffff) return null;
      }
    }
    if (
      codePoint === 9 ||
      codePoint === 10 ||
      codePoint === 12 ||
      codePoint === 13 ||
      codePoint === 160
    ) {
      return { nextIndex: semi + 1, value: ' ' };
    }
    if (
      codePoint < 0x20 ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return null;
    }
    return { nextIndex: semi + 1, value: String.fromCodePoint(codePoint) };
  }

  const named = NAMED_ENTITIES.get(body) ?? NAMED_ENTITIES.get(body.toLowerCase());
  if (named === undefined) return null;
  return { nextIndex: semi + 1, value: named };
}

/** Decodes HTML entities within `[start, end)` in a single linear pass bounded strictly to `[start, end)`. */
function decodeEntitiesSlice(input: string, start: number, end: number): string {
  let firstAmp = -1;
  for (let p = start; p < end; p += 1) {
    if (input.charCodeAt(p) === 38 /* & */) {
      firstAmp = p;
      break;
    }
  }
  if (firstAmp === -1) return input.slice(start, end);

  const parts: string[] = [];
  let segStart = start;
  let i = firstAmp;
  while (i < end) {
    if (input.charCodeAt(i) === 38 /* & */) {
      const decoded = tryDecodeEntity(input, i, end);
      if (decoded) {
        if (i > segStart) parts.push(input.slice(segStart, i));
        parts.push(decoded.value);
        i = decoded.nextIndex;
        segStart = i;
        continue;
      }
    }
    i += 1;
  }
  if (segStart < end) parts.push(input.slice(segStart, end));
  return parts.join('');
}

interface ResolvedHref {
  normalized: string;
  raw: string;
  resolved: string;
}

/**
 * Resolves an anchor `href` attribute value: preserves `mailto:` verbatim, keeps valid absolute
 * `http:`/`https:` URLs verbatim, resolves relative paths against {@link NOAA_TIDES_BASE}, and
 * drops empty or non-`http:`/`https:`/`mailto:` targets.
 */
function resolveHref(rawHref: string): ResolvedHref | undefined {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('mailto:')) {
    return trimmed.length > 'mailto:'.length
      ? { normalized: trimmed, raw: trimmed, resolved: trimmed }
      : undefined;
  }
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
      return { normalized: parsed.href, raw: trimmed, resolved: trimmed };
    } catch {
      return undefined;
    }
  }
  try {
    const parsed = new URL(trimmed, NOAA_TIDES_BASE);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return { normalized: parsed.href, raw: trimmed, resolved: parsed.href };
  } catch {
    return undefined;
  }
}

/** Extracts and resolves the first `href` attribute in a confirmed tag slice `[from, to)`. */
function extractHrefFromTag(input: string, from: number, to: number): ResolvedHref | undefined {
  let p = from;
  while (p < to) {
    while (p < to && isAsciiWhitespace(input.charCodeAt(p))) p += 1;
    if (p >= to) break;

    const nameStart = p;
    while (p < to) {
      const ch = input.charCodeAt(p);
      if (isAsciiWhitespace(ch) || ch === 61 /* = */ || ch === 47 /* / */) break;
      p += 1;
    }
    if (p === nameStart) {
      p += 1;
      continue;
    }
    const attrName = input.slice(nameStart, p).toLowerCase();

    while (p < to && isAsciiWhitespace(input.charCodeAt(p))) p += 1;
    if (p >= to || input.charCodeAt(p) !== 61 /* = */) continue;

    p += 1; // consume '='
    while (p < to && isAsciiWhitespace(input.charCodeAt(p))) p += 1;
    if (p >= to) break;

    let valStart = p;
    let valEnd = p;
    const quote = input.charCodeAt(p);
    if (quote === 34 /* " */ || quote === 39 /* ' */) {
      p += 1;
      valStart = p;
      while (p < to && input.charCodeAt(p) !== quote) p += 1;
      valEnd = p;
      if (p < to) p += 1; // consume closing quote
    } else {
      valStart = p;
      while (p < to && !isAsciiWhitespace(input.charCodeAt(p))) p += 1;
      valEnd = p;
    }

    if (attrName === 'href') {
      return resolveHref(decodeEntitiesSlice(input, valStart, valEnd));
    }
  }
  return undefined;
}

interface ActiveAnchor {
  href: ResolvedHref | undefined;
  parts: string[];
}

function flushAnchor(anchor: ActiveAnchor, output: string[]): void {
  const rawInner = anchor.parts.join('');
  const hasLeadingSpace = rawInner.length > 0 && isAsciiWhitespace(rawInner.charCodeAt(0));
  const hasTrailingSpace =
    rawInner.length > 0 && isAsciiWhitespace(rawInner.charCodeAt(rawInner.length - 1));
  const label = collapseWhitespace(rawInner);

  if (hasLeadingSpace) output.push(' ');
  const { href } = anchor;
  if (!href) {
    if (label.length > 0) output.push(label);
  } else if (label.length === 0) {
    output.push(href.resolved);
  } else if (label === href.raw || label === href.resolved || label === href.normalized) {
    output.push(href.resolved);
  } else {
    output.push(`${label} (${href.resolved})`);
  }
  if (hasTrailingSpace && (label.length > 0 || href !== undefined)) output.push(' ');
}

/**
 * Normalizes one CO-OPS HTML disclaimer string into plain text in strictly linear time:
 * renders `<a href="...">label</a>` as `label (URL)` (resolving relative hrefs against
 * `https://tidesandcurrents.noaa.gov/`, keeping `mailto:` verbatim, avoiding `URL (URL)`),
 * converts `<br>` / `<p>` and block tags to spaces, strips remaining HTML tags, decodes
 * entities once without double-unescaping, and collapses whitespace.
 */
export function normalizeDisclaimerHtml(html: string): string {
  const len = html.length;
  if (len === 0) return '';

  const lastGt = html.lastIndexOf('>');
  // Lazily allocated only if a malformed tag scan exceeds MEMO_SCAN_THRESHOLD; each index has at
  // most 3 quote states (bit 1: unquoted, bit 2: double-quoted, bit 4: single-quoted), bounding
  // total tag-scan work across the entire input to O(n).
  let visitedTagStates: Uint8Array | undefined;

  const findTagEnd = (start: number): number => {
    if (start >= lastGt) return -1;
    let quote = 0;
    for (let j = start + 1; j <= lastGt; j += 1) {
      if (visitedTagStates === undefined && j - start > MEMO_SCAN_THRESHOLD) {
        visitedTagStates = new Uint8Array(lastGt + 1);
      }
      if (visitedTagStates !== undefined) {
        const bit = quote === 0 ? 1 : quote === 34 ? 2 : 4;
        const prev = visitedTagStates[j] ?? 0;
        if ((prev & bit) !== 0) return -1;
        visitedTagStates[j] = prev | bit;
      }
      const ch = html.charCodeAt(j);
      if (quote === 0) {
        if (ch === 62 /* > */) return j;
        if (ch === 60 /* < */) return -1;
        if (ch === 34 /* " */ || ch === 39 /* ' */) quote = ch;
      } else if (ch === quote) {
        quote = 0;
      }
    }
    return -1;
  };

  const output: string[] = [];
  let activeAnchor: ActiveAnchor | null = null;
  let segStart = 0;
  let i = 0;

  const target = () => (activeAnchor ? activeAnchor.parts : output);
  const flushPlain = (end: number) => {
    if (end > segStart) target().push(html.slice(segStart, end));
  };

  while (i < len) {
    const ch = html.charCodeAt(i);
    if (ch === 38 /* & */) {
      const decoded = tryDecodeEntity(html, i, len);
      if (decoded) {
        flushPlain(i);
        target().push(decoded.value);
        i = decoded.nextIndex;
        segStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === 60 /* < */ && i + 1 < len) {
      // HTML comment: consume through `-->`, or through EOF if unclosed.
      if (html.startsWith('<!--', i)) {
        flushPlain(i);
        const close = html.indexOf('-->', i + 4);
        i = close === -1 ? len : close + 3;
        segStart = i;
        continue;
      }

      const next = html.charCodeAt(i + 1);
      const isClosing = next === 47 /* / */;
      const nameStart = isClosing ? i + 2 : i + 1;
      if (nameStart < len && isAsciiLetter(html.charCodeAt(nameStart))) {
        const tagEnd = findTagEnd(i);
        if (tagEnd !== -1) {
          let nameEnd = nameStart + 1;
          while (nameEnd < tagEnd) {
            const nc = html.charCodeAt(nameEnd);
            if (!isAsciiLetter(nc) && !isAsciiDigit(nc) && nc !== 45 /* - */) break;
            nameEnd += 1;
          }
          const afterName = nameEnd < tagEnd ? html.charCodeAt(nameEnd) : 62 /* > */;
          const validTagBoundary =
            nameEnd === tagEnd ||
            isAsciiWhitespace(afterName) ||
            (!isClosing && afterName === 47) /* / */;
          if (validTagBoundary) {
            const tagName = html.slice(nameStart, nameEnd).toLowerCase();

            flushPlain(i);
            if (!isClosing && tagName === 'a') {
              if (activeAnchor) {
                flushAnchor(activeAnchor, output);
                activeAnchor = null;
              }
              const selfClosing = html.charCodeAt(tagEnd - 1) === 47 /* / */;
              const href = extractHrefFromTag(html, nameEnd, selfClosing ? tagEnd - 1 : tagEnd);
              if (selfClosing) {
                if (href) output.push(href.resolved);
              } else {
                activeAnchor = { href, parts: [] };
              }
            } else if (isClosing && tagName === 'a') {
              if (activeAnchor) {
                flushAnchor(activeAnchor, output);
                activeAnchor = null;
              }
            } else if (BLOCK_BREAK_TAGS.has(tagName)) {
              target().push(' ');
            }
            i = tagEnd + 1;
            segStart = i;
            continue;
          }
        }
      }
    }

    i += 1;
  }

  flushPlain(len);
  if (activeAnchor) {
    flushAnchor(activeAnchor, output);
  }

  return collapseWhitespace(output.join(''));
}

/**
 * Normalizes `stations[0].disclaimers.disclaimers[]` into deduplicated, non-empty plain-text
 * disclaimer strings, preserving first-seen order.
 */
export function normalizeStationDisclaimers(
  entries: readonly { text?: string | null | undefined }[] | null | undefined,
): string[] {
  if (!entries || entries.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of entries) {
    if (typeof entry.text !== 'string') continue;
    const text = normalizeDisclaimerHtml(entry.text);
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    normalized.push(text);
  }
  return normalized;
}
