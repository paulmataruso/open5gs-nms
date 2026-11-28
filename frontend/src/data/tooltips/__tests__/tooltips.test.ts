import { describe, it, expect } from 'vitest';
import * as tooltips from '../index';

/**
 * The tooltip corpus is operator-facing documentation shipped as data -- the
 * explanation an operator reads before changing a field on a live core. It is
 * large (25 maps, 313 entries) and was entirely untested, which makes it
 * exactly the kind of content where a mistake ships silently: a tooltip is
 * only ever seen when someone hovers that one field.
 *
 * On the duplicate-text question, the corpus is already single-sourced and the
 * obvious check is wrong for it. Twelve groups of identical text exist, and
 * every one is the same KEY across several maps -- the result of seven 5G maps
 * being built as `{ ...COMMON_TOOLTIPS, <nf-specific> }`. That is sharing
 * working, not copy-paste. The real defect would be the same text under
 * DIFFERENT keys: one field carrying another's explanation, which reads as
 * authoritative and is wrong. The corpus shows the intended handling -- MME's
 * gtpc_address says "functionally the same field as gtpc_server/gtpc_sgwc
 * above" in its own words rather than repeating theirs.
 *
 * These assertions use the RESOLVED objects only. Reading the source would
 * need fs/__dirname, which the frontend's own tsconfig has no types for, so a
 * test that passed under vitest would still fail the build.
 */

type Map_ = Record<string, unknown>;

const MAPS: [string, Map_][] = Object.entries(tooltips)
  .filter(([, v]) => typeof v === 'object' && v !== null && !Array.isArray(v))
  .map(([k, v]): [string, Map_] => [k, v as Map_])
  .sort((a, b) => a[0].localeCompare(b[0]));

const entriesOf = (m: Map_): [string, string][] =>
  Object.entries(m).filter((e): e is [string, string] => typeof e[1] === 'string');

const allEntries: { map: string; key: string; text: string }[] = MAPS.flatMap(([name, m]) =>
  entriesOf(m).map(([key, text]) => ({ map: name, key, text })),
);

const COMMON = tooltips.COMMON_TOOLTIPS as Record<string, string>;

describe('the corpus is actually loaded', () => {
  it('exports a substantial number of maps and entries', () => {
    // Without this, every check below passes vacuously over an empty list --
    // which is how a barrel-file regression would go unnoticed.
    expect(MAPS.length).toBeGreaterThanOrEqual(20);
    expect(allEntries.length).toBeGreaterThanOrEqual(200);
  });

  it('re-exports every tooltip module through the barrel', () => {
    // index.ts is `export *` per module; a module added without a line there
    // is invisible to every consumer.
    for (const expected of [
      'MME_TOOLTIPS', 'HSS_TOOLTIPS', 'PCRF_TOOLTIPS', 'SGWC_TOOLTIPS',
      'PGWC_TOOLTIPS', 'PGWU_TOOLTIPS', 'AMF_TOOLTIPS', 'SMF_TOOLTIPS',
      'UPF_TOOLTIPS', 'NRF_TOOLTIPS', 'SCP_TOOLTIPS', 'AUSF_TOOLTIPS',
      'UDM_TOOLTIPS', 'UDR_TOOLTIPS', 'PCF_TOOLTIPS', 'NSSF_TOOLTIPS',
      'BSF_TOOLTIPS', 'SUBSCRIBER_TOOLTIPS', 'SIM_GENERATOR_TOOLTIPS',
      'SUCI_TOOLTIPS', 'AUTO_CONFIG_TOOLTIPS', 'BACKUP_TOOLTIPS',
      'PLMN_INPUT_TOOLTIPS', 'COMMON_TOOLTIPS',
    ]) {
      expect(MAPS.map(([n]) => n)).toContain(expected);
    }
  });
});

describe('every entry is real text', () => {
  it('has no empty or whitespace-only tooltip', () => {
    const bad = allEntries.filter((e) => e.text.trim().length === 0);
    expect(bad.map((e) => `${e.map}.${e.key}`)).toEqual([]);
  });

  it('has no entry short enough to be a stub', () => {
    // The corpus explains consequences, not field names. Anything under 40
    // characters is a placeholder someone meant to come back to.
    const stubs = allEntries.filter((e) => e.text.trim().length < 40);
    expect(stubs.map((e) => `${e.map}.${e.key} (${e.text.trim().length})`)).toEqual([]);
  });

  it('carries no leftover authoring markers', () => {
    const markers = /\b(TODO|FIXME|TBD|XXX|LOREM IPSUM|PLACEHOLDER|WRITE ME)\b/i;
    const bad = allEntries.filter((e) => markers.test(e.text));
    expect(bad.map((e) => `${e.map}.${e.key}`)).toEqual([]);
  });

  it('has no unresolved template interpolation', () => {
    // A tooltip is static data; a surviving ${...} renders literally on screen.
    const bad = allEntries.filter((e) => /\$\{/.test(e.text));
    expect(bad.map((e) => `${e.map}.${e.key}`)).toEqual([]);
  });

  it('does not start or end with stray whitespace', () => {
    const bad = allEntries.filter((e) => e.text !== e.text.trim());
    expect(bad.map((e) => `${e.map}.${e.key}`)).toEqual([]);
  });
});

describe('no field describes another field', () => {
  const duplicateGroups = (): { keys: string[]; where: string[] }[] => {
    const byText = new Map<string, string[]>();
    for (const e of allEntries) {
      const k = e.text.trim();
      byText.set(k, [...(byText.get(k) ?? []), `${e.map}.${e.key}`]);
    }
    return [...byText.values()]
      .filter((where) => where.length > 1)
      .map((where) => ({ keys: [...new Set(where.map((w) => w.split('.')[1]))], where }));
  };

  it('never documents one field with another field\'s text', () => {
    const crossKey = duplicateGroups().filter((g) => g.keys.length > 1);
    expect(crossKey.map((g) => g.where.join(' == '))).toEqual([]);
  });

  it('never repeats one text twice inside a single map', () => {
    const withinMap = duplicateGroups().filter(
      (g) => new Set(g.where.map((w) => w.split('.')[0])).size === 1,
    );
    expect(withinMap.map((g) => g.where.join(' == '))).toEqual([]);
  });

  it('has the same-key cross-map groups the COMMON spread produces, and only those', () => {
    // Pins the explanation above: identical text is always one shared field
    // appearing in several NF maps, never two different fields.
    const groups = duplicateGroups();
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) {
      expect(g.keys.length, `${g.where.join(' == ')} spans several keys`).toBe(1);
      expect(Object.keys(COMMON)).toContain(g.keys[0]);
    }
  });

  it('has no duplicate keys within one map after normalising case', () => {
    // `s1ap_address` and `S1AP_Address` would both resolve at different call
    // sites and drift apart.
    for (const [name, m] of MAPS) {
      const keys = entriesOf(m).map(([k]) => k.toLowerCase());
      expect(new Set(keys).size, `${name} has case-colliding keys`).toBe(keys.length);
    }
  });
});

describe('the shared-field spread the 5G maps depend on', () => {
  // These seven are `{ ...COMMON_TOOLTIPS, <nf-specific> }`. Deleting that
  // spread from one of them is a silent regression: the NF's editor still
  // renders sbi_address, log_level and the rest, with no tooltip on any of
  // them, and nothing fails to compile. AMF/NRF/SMF are deliberately NOT in
  // this list -- they declare their own SBI entries -- and the SMF and UPF
  // editors import COMMON_TOOLTIPS directly alongside their own map instead.
  const SPREADS_COMMON = [
    'AUSF_TOOLTIPS', 'UDM_TOOLTIPS', 'UDR_TOOLTIPS', 'PCF_TOOLTIPS',
    'NSSF_TOOLTIPS', 'BSF_TOOLTIPS', 'SCP_TOOLTIPS',
  ];

  const mapNamed = (name: string): Record<string, unknown> =>
    (MAPS.find(([n]) => n === name)?.[1] ?? {}) as Record<string, unknown>;

  it('COMMON_TOOLTIPS carries the fields every SBI-speaking NF has', () => {
    for (const key of ['sbi_address', 'sbi_port', 'nrf_uri', 'log_level', 'mcc', 'mnc']) {
      expect(Object.keys(COMMON)).toContain(key);
    }
  });

  it('every map that spreads it resolves all of its keys', () => {
    // PRESENCE, not identity. Spreading first exists precisely so a map can
    // then OVERRIDE an entry, and UDR does: its mongodb_uri explains that UDR
    // is the 3GPP data-repository layer the other NFs read through, rather
    // than repeating the generic text. Asserting equality here would forbid
    // exactly the specialisation the pattern is for.
    const commonKeys = Object.keys(COMMON);
    expect(commonKeys.length).toBeGreaterThanOrEqual(10);
    for (const name of SPREADS_COMMON) {
      const m = mapNamed(name);
      expect(Object.keys(m).length, `${name} is not exported`).toBeGreaterThan(0);
      for (const k of commonKeys) {
        expect(typeof m[k], `${name} lost ${k} — the COMMON spread is gone`).toBe('string');
      }
    }
  });

  it('declares something of its own, so the spread is not the whole map', () => {
    // A contribution is a new key OR a changed value: UDR's only
    // specialisation is its mongodb_uri override, and it has no key outside
    // COMMON at all, so counting new keys alone would wrongly fail it. A map
    // that resolves identically to COMMON is an alias and should be one,
    // rather than a second exported name that silently drifts.
    for (const name of SPREADS_COMMON) {
      const m = mapNamed(name);
      const addsKey = Object.keys(m).some((k) => !(k in COMMON));
      const overrides = Object.keys(COMMON).some((k) => m[k] !== COMMON[k]);
      expect(addsKey || overrides, `${name} resolves identically to COMMON`).toBe(true);
    }
  });
});
