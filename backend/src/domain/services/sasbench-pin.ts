// Pure helpers for the SASBENCH_CONTEXT override in the compose project's .env.
//
// The release default pin lives in docker-compose.yml. An operator-triggered
// update from the UI records the new pin in .env instead, because compose
// reads .env on every `docker compose build`, so the pin survives a plain
// rebuild (an exported env var does not). Removing the line returns the
// deployment to the release default.

const KEY = 'SASBENCH_CONTEXT';
// optional "export ", the key, optional spaces, "=", then the rest of the line.
const LINE_RE = /^(\s*(?:export\s+)?)SASBENCH_CONTEXT(\s*=)(.*)$/;

function unquote(raw: string): string {
  let v = raw.trim();
  const q = v[0];
  if ((q === '"' || q === "'") ) {
    const end = v.indexOf(q, 1);
    if (end > 0) return v.slice(1, end);
    return v.slice(1);
  }
  // Unquoted: an inline comment starts at whitespace + '#'.
  const c = v.search(/\s#/);
  if (c >= 0) v = v.slice(0, c);
  return v.trim();
}

/** The SASBENCH_CONTEXT value in .env text, or null. Last assignment wins. */
export function readPinOverride(envText: string): string | null {
  let found: string | null = null;
  for (const line of envText.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const v = unquote(m[3]);
    found = v === '' ? null : v;
  }
  return found;
}

/**
 * Set SASBENCH_CONTEXT to `value` (string) or remove every assignment (null).
 * Every other line is preserved byte-for-byte, including the trailing newline
 * (or its absence) and CRLF endings.
 */
export function writePinOverride(envText: string, value: string | null): string {
  const parts = envText.split(/(\r?\n)/); // [line, sep, line, sep, ..., line]
  const out: string[] = [];
  let lastIdx = -1;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (!/^\s*#/.test(line) && LINE_RE.test(line)) {
      if (value === null) {
        // drop the line and its separator
        parts[i] = '\0DROP';
      } else {
        lastIdx = i;
      }
    }
  }
  if (value === null) {
    for (let i = 0; i < parts.length; i += 2) {
      if (parts[i] === '\0DROP') { parts[i] = ''; if (i + 1 < parts.length) parts[i + 1] = ''; continue; }
      out.push(parts[i]);
      if (i + 1 < parts.length) out.push(parts[i + 1]);
    }
    return out.join('');
  }
  const newline = /\r\n/.test(envText) ? '\r\n' : '\n';
  if (lastIdx >= 0) {
    // Replace the winning (last) assignment, drop earlier duplicates.
    for (let i = 0; i < parts.length; i += 2) {
      const line = parts[i];
      const isAssign = !/^\s*#/.test(line) && LINE_RE.test(line);
      if (isAssign && i !== lastIdx) { parts[i] = '\0DROP'; continue; }
      if (i === lastIdx) {
        const m = LINE_RE.exec(line)!;
        parts[i] = `${m[1]}${KEY}=${value}`;
      }
    }
    for (let i = 0; i < parts.length; i += 2) {
      if (parts[i] === '\0DROP') { if (i + 1 < parts.length) parts[i + 1] = ''; continue; }
    }
    // A dropped final line without separator leaves nothing to fix up.
    return parts.filter((p) => p !== '\0DROP').join('');
  }
  // Append.
  if (envText === '') return `${KEY}=${value}${newline}`;
  const needsNl = !/\n$/.test(envText);
  return `${envText}${needsNl ? newline : ''}${KEY}=${value}${newline}`;
}
