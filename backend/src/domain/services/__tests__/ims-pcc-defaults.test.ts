import * as fs from 'fs';
import * as path from 'path';
import { imsDefaultPccRules, isImsSessionName, withImsDefaultPccRules } from '../ims-pcc-defaults';
import { SubscriberManagementUseCase } from '../../../application/use-cases/subscriber-management';
import type { SubscriberDto } from '../../../application/dto';

// A subscriber created through the REST API with an `ims` session got no
// PCC rules, while the Subscribers page pre-fills QCI 1 (voice) and QCI 2
// (video). Without them PCRF has nothing to build a dedicated voice bearer
// from, so the handset registers to IMS and then cannot complete a call.

const session = (name: string, pcc_rule?: unknown[]): { name: string; type: number; ambr: unknown; qos: unknown; pcc_rule?: unknown[] } => ({
  name,
  type: 1,
  ambr: { uplink: { value: 1, unit: 3 }, downlink: { value: 1, unit: 3 } },
  qos: { index: 5, arp: { priority_level: 1, pre_emption_capability: 1, pre_emption_vulnerability: 1 } },
  ...(pcc_rule ? { pcc_rule } : {}),
});

const CUSTOM_RULE = {
  qos: {
    index: 1,
    arp: { priority_level: 9, pre_emption_capability: 1, pre_emption_vulnerability: 1 },
    mbr: { downlink: { value: 64, unit: 1 }, uplink: { value: 64, unit: 1 } },
    gbr: { downlink: { value: 64, unit: 1 }, uplink: { value: 64, unit: 1 } },
  },
};

const qcis = (rules: unknown[] | undefined): number[] =>
  (rules ?? []).map((r) => (r as { qos: { index: number } }).qos.index);

describe('imsDefaultPccRules', () => {
  it('is QCI 1 and QCI 2, the voice and video GBR bearers', () => {
    expect(qcis(imsDefaultPccRules())).toEqual([1, 2]);
  });

  it('returns a fresh copy each call', () => {
    const a = imsDefaultPccRules();
    a[0].qos.index = 99;
    expect(imsDefaultPccRules()[0].qos.index).toBe(1);
  });

  it('matches the Subscribers page template exactly', () => {
    // The frontend is a separate build context and cannot import the backend
    // definition, so the two are pinned together here instead.
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../../../frontend/src/components/subscribers/ims-session-template.ts'),
      'utf-8',
    );
    const m = src.match(/export const IMS_DEFAULT_PCC_RULES: PccRule\[\] = (\[[\s\S]*?\n\]);/);
    expect(m).not.toBeNull();
    // A plain literal of numbers: quote its keys, drop trailing commas, parse.
    const json = m![1].replace(/([A-Za-z_]\w*):/g, '"$1":').replace(/,(\s*[}\]])/g, '$1');
    const frontend = JSON.parse(json) as unknown;
    expect(frontend).toEqual(imsDefaultPccRules());
    expect(src).toMatch(/pcc_rule: IMS_DEFAULT_PCC_RULES/);
  });
});

describe('isImsSessionName', () => {
  it.each([['ims', true], ['IMS', true], [' ims ', true], ['internet', false], ['ims2', false], [undefined, false]])(
    '%p -> %p', (name, expected) => expect(isImsSessionName(name)).toBe(expected),
  );
});

describe('withImsDefaultPccRules', () => {
  it('fills an ims session with no pcc_rule key', () => {
    const [sl] = withImsDefaultPccRules([{ sst: 1, session: [session('ims')] }]);
    expect(qcis(sl.session[0].pcc_rule)).toEqual([1, 2]);
  });

  it('fills an ims session with an empty pcc_rule list', () => {
    const [sl] = withImsDefaultPccRules([{ sst: 1, session: [session('ims', [])] }]);
    expect(qcis(sl.session[0].pcc_rule)).toEqual([1, 2]);
  });

  it('never replaces rules the caller supplied', () => {
    const [sl] = withImsDefaultPccRules([{ sst: 1, session: [session('ims', [CUSTOM_RULE])] }]);
    expect(sl.session[0].pcc_rule).toEqual([CUSTOM_RULE]);
  });

  it('leaves non-ims sessions alone', () => {
    const [sl] = withImsDefaultPccRules([{ sst: 1, session: [session('internet', [])] }]);
    expect(sl.session[0].pcc_rule).toEqual([]);
  });

  it('does not mutate its input', () => {
    const input = [{ sst: 1, session: [session('ims', [])] }];
    const snapshot = JSON.stringify(input);
    withImsDefaultPccRules(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('on an update, fills an ims session new to its slice', () => {
    const previous = [{ sst: 1, session: [session('internet')] }];
    const [sl] = withImsDefaultPccRules([{ sst: 1, session: [session('internet'), session('ims')] }], previous);
    expect(qcis(sl.session[1].pcc_rule)).toEqual([1, 2]);
  });

  it('on an update, leaves an ims session the subscriber already had with no rules', () => {
    // The operator removed the rules on purpose, or chose to keep none;
    // re-adding them on every save would make that impossible.
    const previous = [{ sst: 1, session: [session('ims', [])] }];
    const [sl] = withImsDefaultPccRules([{ sst: 1, session: [session('ims', [])] }], previous);
    expect(sl.session[0].pcc_rule).toEqual([]);
  });

  it('on an update, treats an ims session in a different slice as new', () => {
    const previous = [{ sst: 1, session: [session('ims', [])] }];
    const [, sl2] = withImsDefaultPccRules(
      [{ sst: 1, session: [session('ims', [])] }, { sst: 1, sd: '000001', session: [session('ims')] }],
      previous,
    );
    expect(qcis(sl2.session[0].pcc_rule)).toEqual([1, 2]);
  });
});

// ── Through the use case: create, update and Bulk Add APN ─────────────────────

function makeUseCase(existing: Record<string, unknown> | null) {
  const created: unknown[] = [];
  const updated: Array<{ imsi: string; dto: Partial<SubscriberDto> }> = [];
  const repo = {
    findByImsi: jest.fn((imsi: string) => Promise.resolve(existing && existing.imsi === imsi ? existing : null)),
    create: jest.fn((s: unknown) => { created.push(s); return Promise.resolve(); }),
    update: jest.fn((imsi: string, dto: Partial<SubscriberDto>) => { updated.push({ imsi, dto }); return Promise.resolve(); }),
    findAllFull: jest.fn(() => Promise.resolve(existing ? [existing] : [])),
    getAllFramedRoutes: jest.fn(() => Promise.resolve([])),
  };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const audit = { log: jest.fn(() => Promise.resolve()) };
  const configRepo = {
    loadSmf: (): Promise<{ session: unknown[] }> => Promise.resolve({ session: [] }),
    loadUpf: (): Promise<{ session: unknown[] }> => Promise.resolve({ session: [] }),
  };
  const uc = new SubscriberManagementUseCase(
    repo as never, audit as never, logger as never, {} as never, configRepo as never, {} as never,
  );
  return { uc, created, updated };
}

const IMSI = '001010000000001';
const baseDto = (sessions: unknown[]): SubscriberDto => ({
  imsi: IMSI,
  security: { k: '465B5CE8B199B49FAA5F0A2EE238A6BC', opc: 'E8ED289DEBA952E4283B54E88E6183CA', amf: '8000' },
  ambr: { uplink: { value: 1, unit: 3 }, downlink: { value: 1, unit: 3 } },
  slice: [{ sst: 1, default_indicator: true, session: sessions }],
} as unknown as SubscriberDto);

type StoredSlices = Array<{ session: Array<{ name: string; pcc_rule?: unknown[] }> }>;

describe('SubscriberManagementUseCase applies the ims defaults', () => {
  it('create: an ims session sent without rules is stored with QCI 1 and 2', async () => {
    const { uc, created } = makeUseCase(null);
    await uc.create(baseDto([session('internet'), session('ims')]));
    const slices = (created[0] as { slice: StoredSlices }).slice;
    expect(qcis(slices[0].session[1].pcc_rule)).toEqual([1, 2]);
    expect(slices[0].session[0].pcc_rule).toBeUndefined();
  });

  it('create: caller-supplied rules are stored as sent', async () => {
    const { uc, created } = makeUseCase(null);
    await uc.create(baseDto([session('ims', [CUSTOM_RULE])]));
    expect((created[0] as { slice: StoredSlices }).slice[0].session[0].pcc_rule).toEqual([CUSTOM_RULE]);
  });

  it('update: adding an ims session fills its rules', async () => {
    const existing = { ...baseDto([session('internet')]) };
    const { uc, updated } = makeUseCase(existing);
    await uc.update(IMSI, { slice: baseDto([session('internet'), session('ims', [])]).slice });
    const slices = updated[0].dto.slice as unknown as StoredSlices;
    expect(qcis(slices[0].session[1].pcc_rule)).toEqual([1, 2]);
  });

  it('update: an existing ims session kept empty stays empty', async () => {
    const existing = { ...baseDto([session('ims', [])]) };
    const { uc, updated } = makeUseCase(existing);
    await uc.update(IMSI, { slice: baseDto([session('ims', [])]).slice });
    expect((updated[0].dto.slice as unknown as StoredSlices)[0].session[0].pcc_rule).toEqual([]);
  });

  it('update: caller-supplied rules on a new ims session are kept', async () => {
    const existing = { ...baseDto([session('internet')]) };
    const { uc, updated } = makeUseCase(existing);
    await uc.update(IMSI, { slice: baseDto([session('ims', [CUSTOM_RULE])]).slice });
    expect((updated[0].dto.slice as unknown as StoredSlices)[0].session[0].pcc_rule).toEqual([CUSTOM_RULE]);
  });

  it('bulk add APN: an ims session without rules is added with QCI 1 and 2', async () => {
    const existing = { ...baseDto([session('internet')]) };
    const { uc, updated } = makeUseCase(existing);
    await uc.bulkAddApn([session('ims')], false, 1, undefined, 'admin');
    const slices = updated[0].dto.slice as unknown as StoredSlices;
    expect(slices[0].session.map((s) => s.name)).toEqual(['internet', 'ims']);
    expect(qcis(slices[0].session[1].pcc_rule)).toEqual([1, 2]);
  });
});
