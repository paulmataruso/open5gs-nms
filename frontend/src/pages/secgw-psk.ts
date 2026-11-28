// Pre-shared-key generation/validation and option-label lookup for the Security
// Gateway page. Kept out of SecGWPage.tsx so that file exports only components
// and Vite Fast Refresh keeps working.

export function optionLabel<T extends string>(options: { label: string; value: T }[], value: T): string {
  return options.find(o => o.value === value)?.label ?? value;
}

export function generateRandomPsk(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export const randChar = (set: string): string => set[crypto.getRandomValues(new Uint32Array(1))[0] % set.length];

// Nokia's own IPsec page rejects a plain hex PSK — confirmed live (2026-08-14) via the
// radio's own validation error: min 8/max 128 chars, >=2 digits, both upper and lower
// case, >=1 non-alphanumeric char, no space or quotation mark, and no two identical
// characters back-to-back. Ambiguous-looking chars (0/O, 1/l/I) are excluded so an
// operator copying this by eye onto the radio's own page doesn't mistranscribe it.
// Uses rejection sampling rather than constructing-then-patching a candidate — an earlier
// version tried to fix up shuffled duplicates in place, which could silently overwrite one
// of the two required digits and produce a PSK that still failed Nokia's own check.
export function generateNokiaPsk(): string {
  const LOWER = 'abcdefghijkmnpqrstuvwxyz';
  const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const DIGITS = '23456789';
  const SPECIAL = '!@#$%^&*-_=+.,:;?~';
  const ALL = LOWER + UPPER + DIGITS + SPECIAL;

  for (let attempt = 0; attempt < 500; attempt++) {
    const candidate = Array.from({ length: 20 }, () => randChar(ALL)).join('');
    if (!nokiaPskError(candidate)) return candidate;
  }
  // Unreachable in practice — the charset mix converges within a handful of attempts —
  // but never hand back a PSK that wasn't actually validated.
  throw new Error("Failed to generate a PSK satisfying Nokia's complexity rule");
}

// Mirrors Nokia's own validation rule (see generateNokiaPsk's comment) so a manually-typed
// PSK gets caught here instead of only failing later when pasted into the radio's page.
export function nokiaPskError(psk: string): string | null {
  if (psk.length < 8 || psk.length > 128) return 'PSK must be 8-128 characters';
  if (/[\s"']/.test(psk)) return 'PSK cannot contain spaces or quotation marks';
  if ((psk.match(/\d/g) ?? []).length < 2) return 'PSK needs at least 2 digits';
  if (!/[a-z]/.test(psk) || !/[A-Z]/.test(psk)) return 'PSK needs both upper and lower case letters';
  if (!/[^a-zA-Z0-9]/.test(psk)) return 'PSK needs at least one non-alphanumeric character';
  for (let i = 1; i < psk.length; i++) {
    if (psk[i] === psk[i - 1]) return 'PSK cannot have the same character twice in a row';
  }
  return null;
}
