import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * rfPlanning.ts builds TWO axios instances (general + projects) at import time.
 * Each mock is keyed by baseURL so a call routed through the wrong instance
 * (which would 404 on the backend) is caught, not just a wrong path.
 */
const h = vi.hoisted(() => ({
  cfgs: [] as Array<{ baseURL: string; [k: string]: unknown }>,
  inst: {} as Record<string, { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> }>,
}));

vi.mock('axios', () => ({
  default: {
    create: (cfg: { baseURL: string }) => {
      h.cfgs.push(cfg);
      const i = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() };
      h.inst[cfg.baseURL] = i;
      return i;
    },
  },
}));

import { rfPlanningApi, rfPlanningProjectsApi, type LatLon } from '../rfPlanning';

const gen = () => h.inst['/api/rf-planning'];
const prj = () => h.inst['/api/rf-planning/projects'];

beforeEach(() => {
  for (const i of Object.values(h.inst)) for (const m of Object.values(i)) m.mockReset();
});

describe('instances', () => {
  it('creates a general and a projects client with credentials', () => {
    expect(h.cfgs.map((c) => c.baseURL).sort()).toEqual(['/api/rf-planning', '/api/rf-planning/projects']);
    for (const c of h.cfgs) expect(c.withCredentials).toBe(true);
  });
});

describe('rfPlanningApi', () => {
  it('linkBudget posts input and returns the whole envelope (not narrowed)', async () => {
    const input = { txPowerDbm: 1 } as never;
    const body = { ok: true, result: { eirpDbm: 1 } };
    gen().post.mockResolvedValue({ data: body });
    expect(await rfPlanningApi.linkBudget(input)).toBe(body);
    expect(gen().post).toHaveBeenCalledWith('/link-budget', input);
  });
  it('pointAnalysis posts input and returns the whole envelope', async () => {
    const input = { siteLat: 1 } as never;
    const body = { ok: true };
    gen().post.mockResolvedValue({ data: body });
    expect(await rfPlanningApi.pointAnalysis(input)).toBe(body);
    expect(gen().post).toHaveBeenCalledWith('/point-analysis', input);
  });
  it('coverageGrid posts input and returns the whole envelope', async () => {
    const input = { radiusM: 5 } as never;
    const body = { ok: true };
    gen().post.mockResolvedValue({ data: body });
    expect(await rfPlanningApi.coverageGrid(input)).toBe(body);
    expect(gen().post).toHaveBeenCalledWith('/coverage-grid', input);
  });
  it('lteBands narrows to data.bands', async () => {
    gen().get.mockResolvedValue({ data: { bands: [{ band: 48 }], other: 1 } });
    expect(await rfPlanningApi.lteBands()).toEqual([{ band: 48 }]);
    expect(gen().get).toHaveBeenCalledWith('/lte-bands');
  });
});

describe('rfPlanningProjectsApi', () => {
  it('list GETs / and narrows to data.projects', async () => {
    prj().get.mockResolvedValue({ data: { projects: [{ id: 'a' }], x: 1 } });
    expect(await rfPlanningProjectsApi.list()).toEqual([{ id: 'a' }]);
    expect(prj().get).toHaveBeenCalledWith('/');
  });
  it('get GETs /:id and narrows to data.project', async () => {
    prj().get.mockResolvedValue({ data: { project: { id: 'a' } } });
    expect(await rfPlanningProjectsApi.get('a')).toEqual({ id: 'a' });
    expect(prj().get).toHaveBeenCalledWith('/a');
  });
  it('create posts name+description and narrows to data.project', async () => {
    prj().post.mockResolvedValue({ data: { project: { id: 'n' } } });
    expect(await rfPlanningProjectsApi.create('N', 'D')).toEqual({ id: 'n' });
    expect(prj().post).toHaveBeenCalledWith('/', { name: 'N', description: 'D' });
  });
  it('create with no description still sends the key as undefined (axios drops it in JSON)', async () => {
    prj().post.mockResolvedValue({ data: { project: {} } });
    await rfPlanningProjectsApi.create('N');
    expect(prj().post).toHaveBeenCalledWith('/', { name: 'N', description: undefined });
  });
  it('update PUTs the patch and narrows to data.project', async () => {
    const patch = { name: 'x' };
    prj().put.mockResolvedValue({ data: { project: { id: 'a' } } });
    expect(await rfPlanningProjectsApi.update('a', patch)).toEqual({ id: 'a' });
    expect(prj().put).toHaveBeenCalledWith('/a', patch);
  });
  it('remove DELETEs /:id and resolves void', async () => {
    prj().delete.mockResolvedValue({ data: { success: true } });
    expect(await rfPlanningProjectsApi.remove('a')).toBeUndefined();
    expect(prj().delete).toHaveBeenCalledWith('/a');
  });
  it('compareSites posts the four fields and narrows to data.results', async () => {
    const poly: LatLon[] = [{ lat: 1, lon: 2 }];
    prj().post.mockResolvedValue({ data: { results: [{ siteId: 's' }] } });
    expect(await rfPlanningProjectsApi.compareSites('a', poly, -90, 500, 10)).toEqual([{ siteId: 's' }]);
    expect(prj().post).toHaveBeenCalledWith('/a/compare-sites', {
      targetPolygon: poly, minAcceptableSignalDbm: -90, radiusM: 500, resolution: 10,
    });
  });
  it('compareSites leaves optional radius/resolution undefined', async () => {
    prj().post.mockResolvedValue({ data: { results: [] } });
    await rfPlanningProjectsApi.compareSites('a', [], -90);
    expect(prj().post).toHaveBeenCalledWith('/a/compare-sites', {
      targetPolygon: [], minAcceptableSignalDbm: -90, radiusM: undefined, resolution: undefined,
    });
  });
  it('interference posts options and returns the whole envelope', async () => {
    const opts = { radiusM: 1 };
    const body = { ok: true };
    prj().post.mockResolvedValue({ data: body });
    expect(await rfPlanningProjectsApi.interference('a', opts)).toBe(body);
    expect(prj().post).toHaveBeenCalledWith('/a/interference', opts);
  });
  it('interference defaults options to {} so the body is never undefined', async () => {
    prj().post.mockResolvedValue({ data: {} });
    await rfPlanningProjectsApi.interference('a');
    expect(prj().post).toHaveBeenCalledWith('/a/interference', {});
  });
  it('addSurveyPoint posts the point and narrows to data.project', async () => {
    const pt = { lat: 1, lon: 2, measuredDbm: -80 };
    prj().post.mockResolvedValue({ data: { project: { id: 'a' } } });
    expect(await rfPlanningProjectsApi.addSurveyPoint('a', 's1', pt)).toEqual({ id: 'a' });
    expect(prj().post).toHaveBeenCalledWith('/a/sites/s1/survey-points', pt);
  });
  it('removeSurveyPoint DELETEs by index and narrows to data.project', async () => {
    prj().delete.mockResolvedValue({ data: { project: { id: 'a' } } });
    expect(await rfPlanningProjectsApi.removeSurveyPoint('a', 's1', 3)).toEqual({ id: 'a' });
    expect(prj().delete).toHaveBeenCalledWith('/a/sites/s1/survey-points/3');
  });
  it('calibration narrows to data.result, preserving null', async () => {
    prj().get.mockResolvedValue({ data: { result: null } });
    expect(await rfPlanningProjectsApi.calibration('a', 's1')).toBeNull();
    expect(prj().get).toHaveBeenCalledWith('/a/sites/s1/calibration');
  });
  it('reportUrl only builds a string and makes no request', () => {
    expect(rfPlanningProjectsApi.reportUrl('a')).toBe('/api/rf-planning/projects/a/report.pdf');
    for (const i of Object.values(h.inst)) for (const m of Object.values(i)) expect(m).not.toHaveBeenCalled();
  });
  it('does NOT encode ids in paths (documents current passthrough behaviour)', async () => {
    // Ids are server-generated; pinned so a future change is a conscious one.
    prj().get.mockResolvedValue({ data: { project: {} } });
    await rfPlanningProjectsApi.get('a b/c');
    expect(prj().get).toHaveBeenCalledWith('/a b/c');
  });
});
