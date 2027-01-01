import { linkValidationSubsToOcs, unlinkValidationSubFromOcs, ValidationOcsDeps } from '../validation-ocs';
import * as fs from 'fs';
import * as path from 'path';

type Calls = { assign: Array<[string, Array<{ imsi: string }>]>; remove: string[][] };

function deps(over: Partial<ValidationOcsDeps> = {}): { d: ValidationOcsDeps; calls: Calls } {
  const calls: Calls = { assign: [], remove: [] };
  const d: ValidationOcsDeps = {
    readState: () => ({ defaultOfferId: 'plan-x-bundle' }),
    assign: (offer, subs) => { calls.assign.push([offer, subs]); return Promise.resolve({ ok: true, assigned: subs.length, failed: 0 }); },
    remove: (ids) => { calls.remove.push(ids); return Promise.resolve({ ok: true }); },
    ...over,
  };
  return { d, calls };
}

describe('UE Validation test subscribers and OCS Gy', () => {
  it('links every test IMSI to the default offer when OCS is configured', async () => {
    const { d, calls } = deps();
    const msg = await linkValidationSubsToOcs(['001010000009906', '001010000009907'], d);
    expect(calls.assign).toEqual([['plan-x-bundle', [{ imsi: '001010000009906' }, { imsi: '001010000009907' }]]]);
    expect(msg).toMatch(/Linked 2 test subscriber/);
  });

  it('does nothing when OCS was never configured', async () => {
    const { d, calls } = deps({ readState: () => null });
    expect(await linkValidationSubsToOcs(['001010000009906'], d)).toBeNull();
    await unlinkValidationSubFromOcs('001010000009906', d);
    expect(calls.assign).toHaveLength(0);
    expect(calls.remove).toHaveLength(0);
  });

  it('warns rather than failing when there is no default offer', async () => {
    const { d, calls } = deps({ readState: () => ({}) });
    expect(await linkValidationSubsToOcs(['001010000009906'], d)).toMatch(/^WARN: .*no default offer/);
    expect(calls.assign).toHaveLength(0);
  });

  it('never throws when OCS is unreachable', async () => {
    const { d } = deps({ assign: () => Promise.reject(new Error('rpc timeout')), remove: () => Promise.reject(new Error('down')) });
    await expect(linkValidationSubsToOcs(['001010000009906'], d)).resolves.toMatch(/^WARN: .*rpc timeout/);
    await expect(unlinkValidationSubFromOcs('001010000009906', d)).resolves.toBeUndefined();
  });

  it('removes a deleted test subscriber from OCS', async () => {
    const { d, calls } = deps();
    await unlinkValidationSubFromOcs('001010000009908', d);
    expect(calls.remove).toEqual([['001010000009908']]);
  });

  it('validation-controller links after creating subscribers and unlinks on delete', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'validation-controller.ts'), 'utf8');
    const created = src.indexOf('subscribers created successfully`');
    const linked = src.indexOf('await linkValidationSubsToOcs(session.imsis)');
    const containers = src.indexOf('Starting 5G container');
    expect(created).toBeGreaterThan(0);
    expect(linked).toBeGreaterThan(created);
    expect(containers).toBeGreaterThan(linked);
    const del = src.indexOf('export async function safeDeleteTestImsi(');
    const delEnd = src.indexOf('\n}\n', del);
    expect(src.slice(del, delEnd)).toMatch(/await subscriberRepo\.delete\(imsi\);\s*await unlinkValidationSubFromOcs\(imsi\);/);
  });
});
