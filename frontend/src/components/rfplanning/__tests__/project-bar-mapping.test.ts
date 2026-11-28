import { describe, it, expect } from 'vitest';
import { siteToRadio, radioToSite } from '../project-mapping';
import type { RfPlanningSite } from '../../../api/rfPlanning';
import type { PlanningRadio } from '../../../api/rfSimulation';

const site: RfPlanningSite = {
  id: 's1', name: 'Tower', towerId: 't9',
  siteLat: 37.1, siteLon: -122.2, siteHeightM: 30,
  azimuthDeg: 120, horizontalBeamwidthDeg: 65,
  verticalBeamwidthDeg: 7, mechanicalDowntiltDeg: 4, electricalDowntiltDeg: 2, frontToBackDb: 25,
  txPowerDbm: 30, cableLossDb: 1, connectorLossDb: 0.5, antennaGainDbi: 17,
  frequencyMhz: 3600, receiverHeightM: 2, propagationModel: 'itm' as never, pathLossExponent: 3.3,
};

describe('siteToRadio', () => {
  it('loads as a single-sector radio keyed on the site id', () => {
    const r = siteToRadio(site);
    expect(r.siteId).toBe('s1');
    expect(r.sectorLabel).toBe('Omni');
    expect(r.azimuthDeg).toBe(120);
    expect(r.beamWidthDeg).toBe(65);
    expect(r.mechanicalDowntiltDeg).toBe(4);
    expect(r.txPowerDbm).toBe(30);
    expect(r.txAntennaGainDbi).toBe(17);
    expect(r.antennaHeightM).toBe(30);
    expect(r.frequencyGhz).toBe(3.6);
    expect(r.technology).toBe('5g');
    expect(r.receiverHeightM).toBe(2);
  });
  it('defaults frequency/technology/downtilt/receiver height when absent', () => {
    const r = siteToRadio({ ...site, frequencyMhz: undefined, mechanicalDowntiltDeg: undefined, receiverHeightM: undefined });
    expect(r.frequencyGhz).toBe(3.6);
    expect(r.mechanicalDowntiltDeg).toBe(0);
    expect(r.receiverHeightM).toBe(1.5);
    expect(siteToRadio({ ...site, frequencyMhz: 1800 }).technology).toBe('4g');
  });
  it('DROPS: towerId, vertical beamwidth, electrical tilt and front-to-back are not loaded', () => {
    // A 3-sector tower saved by another page loses its grouping and its
    // elevation pattern the moment it is loaded here.
    const r = siteToRadio(site);
    expect(r.verticalBeamwidthDeg).toBeUndefined();
    expect(r.electricalDowntiltDeg).toBeUndefined();
    expect(r.frontToBackDb).toBeUndefined();
    expect(r.siteId).not.toBe('t9');
  });
});

describe('radioToSite', () => {
  it('writes edited radio fields over the original and keeps unmodelled fields', () => {
    const edited: PlanningRadio = { ...siteToRadio(site), azimuthDeg: 240, txPowerDbm: 33, frequencyGhz: 3.55, name: 'New' };
    const s = radioToSite(edited, site);
    expect(s.azimuthDeg).toBe(240);
    expect(s.txPowerDbm).toBe(33);
    expect(s.frequencyMhz).toBe(3550);
    expect(s.name).toBe('New');
    // Preserved because the original is spread underneath.
    expect(s.towerId).toBe('t9');
    expect(s.verticalBeamwidthDeg).toBe(7);
    expect(s.electricalDowntiltDeg).toBe(2);
    expect(s.cableLossDb).toBe(1);
    expect(s.pathLossExponent).toBe(3.3);
    expect(s.propagationModel).toBe('itm');
  });
  it('round-trips the fields the workspace edits', () => {
    const s = radioToSite(siteToRadio(site), site);
    expect(s).toEqual({ ...site, frequencyMhz: 3600 });
  });
  it('builds a fresh site with zero losses when there is no original', () => {
    const s = radioToSite(siteToRadio(site));
    expect(s.cableLossDb).toBe(0);
    expect(s.connectorLossDb).toBe(0);
    expect(s.azimuthDeg).toBe(120);
    expect(s.siteLat).toBe(37.1);
  });
  it('DROPS: sectorLabel, siteId grouping, technology, bandwidth, load factor and sensitivity', () => {
    // None has a field on the stored site, so a second sector on the same
    // mast is saved as an unrelated site and comes back as Omni.
    const radio: PlanningRadio = { ...siteToRadio(site), siteId: 'mast', sectorLabel: 'B', bandwidthMhz: 40, loadFactor: 0.2 };
    const back = siteToRadio(radioToSite(radio, site));
    expect(back.siteId).toBe('s1');
    expect(back.sectorLabel).toBe('Omni');
    expect(back.bandwidthMhz).toBe(20);
    expect(back.loadFactor).toBe(0.7);
  });
});
