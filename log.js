/** One-line timestamped log: [2026-10-14 03:06:52] [LEVEL] message */
export function log(level, message) {
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${timestamp}] [${level}] ${message}`);
}

/** Longest display name kept for logs, in code points (the apps cap names at 32 too). */
export const MAX_LOG_NAME = 32;

/**
 * A peer's self-chosen display name made safe for one log line, or '' when there is none.
 * Untrusted input: control characters and line/paragraph separators (they could forge log
 * lines), format characters such as zero-width and bidi marks (they could hide or reorder text)
 * are removed, whitespace runs become one space, and the result is cut to MAX_LOG_NAME code
 * points. Total: any value that isn't a string gives ''.
 * @param {unknown} raw
 */
export function cleanPeerName(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw
    .slice(0, MAX_LOG_NAME * 8) // bound the work on huge inputs before the regexes
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '') // Cs: a pair the slice above cut in half
    .replace(/\s+/gu, ' ')
    .trim();
  return [...text].slice(0, MAX_LOG_NAME).join('').trim();
}

/**
 * How a log line names a peer: its id, then its quoted display name when it gave one.
 * @param {string | null | undefined} peerId
 * @param {string | undefined} [name]
 */
export function peerLabel(peerId, name) {
  const id = peerId || '(none)';
  return name ? `${id} ${JSON.stringify(name)}` : id;
}
