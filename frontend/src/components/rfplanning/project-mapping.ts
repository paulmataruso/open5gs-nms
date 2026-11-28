import type { RfPlanningSite } from '../../api/rfPlanning';
import type { PlanningRadio } from '../../api/rfSimulation';

// RF-planning project mapping: converts a saved project SITE to the editor's
// RADIO shape and back.
//
// Kept OUT of ProjectBar.tsx so the page keeps Fast Refresh: exporting a
// non-component from a .tsx that also exports a component trips
// react-refresh/only-export-components.

/** A saved site becomes a planning radio. */
// Neither mapper is exported: both are used only in this file, and a
// non-component export disables Fast Refresh for the whole module.
export function siteToRadio(site: RfPlanningSite): PlanningRadio {
  const frequencyGhz = site.frequencyMhz ? site.frequencyMhz / 1000 : 3.6;
  return {
    id: site.id,
    // The saved schema has no concept of a multi-sector site, so each stored
    // site loads as its own single-sector site. Grouping them afterwards would
    // mean guessing which ones share a mast from their coordinates, and a
    // wrong guess would make one radio's edits silently move another.
    siteId: site.id,
    siteName: site.name,
    sectorLabel: 'Omni',
    name: site.name,
    latitude: site.siteLat,
    longitude: site.siteLon,
    azimuthDeg: site.azimuthDeg,
    // Saved projects predate the technology field; infer from frequency so a
    // 3.5 GHz CBRS site loads as 5G rather than defaulting to LTE.
    technology: frequencyGhz >= 3 ? '5g' : '4g',
    frequencyGhz,
    bandwidthMhz: 20,
    txPowerDbm: site.txPowerDbm,
    txAntennaGainDbi: site.antennaGainDbi,
    antennaHeightM: site.siteHeightM,
    beamWidthDeg: site.horizontalBeamwidthDeg,
    mechanicalDowntiltDeg: site.mechanicalDowntiltDeg ?? 0,
    receiverSensitivityDbm: -110,
    receiverHeightM: site.receiverHeightM ?? 1.5,
    loadFactor: 0.7,
  };
}

/**
 * Merge a planning radio back onto its original site, keeping every field this
 * workspace does not edit. Round-tripping through a fresh object would quietly
 * discard the propagation-model and terrain settings a site may carry.
 */
export function radioToSite(radio: PlanningRadio, original?: RfPlanningSite): RfPlanningSite {
  return {
    ...(original ?? {
      id: radio.id, name: radio.name,
      siteLat: radio.latitude, siteLon: radio.longitude, siteHeightM: radio.antennaHeightM,
      azimuthDeg: radio.azimuthDeg, horizontalBeamwidthDeg: radio.beamWidthDeg,
      txPowerDbm: radio.txPowerDbm, cableLossDb: 0, connectorLossDb: 0,
      antennaGainDbi: radio.txAntennaGainDbi,
    }),
    id: radio.id,
    name: radio.name,
    siteLat: radio.latitude,
    siteLon: radio.longitude,
    siteHeightM: radio.antennaHeightM,
    azimuthDeg: radio.azimuthDeg,
    horizontalBeamwidthDeg: radio.beamWidthDeg,
    mechanicalDowntiltDeg: radio.mechanicalDowntiltDeg,
    txPowerDbm: radio.txPowerDbm,
    antennaGainDbi: radio.txAntennaGainDbi,
    frequencyMhz: Math.round(radio.frequencyGhz * 1000),
    receiverHeightM: radio.receiverHeightM,
  };
}
