/**
 * The real host behind L3 mode's ports. Every write here is an existing
 * helper — dummy interfaces through `dummy-interface.ts` (the same
 * systemd-networkd persistence the module controllers' own dummy mode uses),
 * OSPF through the FRR controller's guarded path — so nothing here is a
 * second implementation of anything.
 */

import * as fs from 'fs';
import { createDummyInterface, deleteDummyInterface, dummyNetdevPath, dummyNetworkPath } from '../../../infrastructure/network/dummy-interface';
import { detectMainInterface } from '../../../infrastructure/network/main-interface';
import {
  HostLivenessRunner, unbindAddress, removeNetplanDropIn, persistNetplanFile,
} from '../../../infrastructure/network/secondary-address';
import {
  readL3HostFacts, interfaceExists, bindTransitAddress, linkUp, readUePools,
} from '../../../infrastructure/network/l3-host-facts';
import { probeAddresses } from '../../../domain/services/address-liveness';
import {
  transitNetplanDropIn, AUTOCONFIG_TRANSIT_NETPLAN_FILE, AUTOCONFIG_NETPLAN_FILE,
  type AutoconfigManifest,
} from '../../../domain/services/autoconfig-apply';
import { planAutoconfigOspf, applyAutoconfigOspf } from '../../../interfaces/rest/frr-controller';
import type { L3ReadPort, L3WritePort } from './autoconfig-l3-network';

export function hostL3ReadPort(readManifest: () => AutoconfigManifest | null): L3ReadPort {
  return {
    managementInterface: async () => (await detectMainInterface())?.name ?? null,
    interfaceExists,
    facts: readL3HostFacts,
    manifest: readManifest,
    planOspf: (desired, mgmt, withdraw) => planAutoconfigOspf(desired, mgmt, readUePools(), withdraw),
  };
}

export function hostL3WritePort(
  readManifest: () => AutoconfigManifest | null,
  writeManifest: (m: AutoconfigManifest) => void,
  log: (s: string) => void,
): L3WritePort {
  return {
    ...hostL3ReadPort(readManifest),
    probeTransit: async (iface, ip): Promise<true | string> => {
      // The interface has no address yet, so ping cannot send from it and the
      // neighbour-table fallback would see nothing: an answer of "free" would
      // mean nothing. arping -D sends from 0.0.0.0 and is the one probe that
      // works here, so without it this refuses rather than guessing.
      await linkUp(iface);
      const runner = new HostLivenessRunner(iface);
      const res = (await probeAddresses(runner, [ip])).get(ip);
      if (runner.unavailable.has('arping')) {
        return `cannot check ${ip} on ${iface}: arping is not installed, and it is the only duplicate-address ` +
          'probe that works on an interface with no address yet. Install arping (iputils-arping), configure ' +
          'the transit address yourself, or set AUTOCONFIG_SKIP_IP_CHECK=true.';
      }
      if (!res || res.taken) return `${ip} is already in use on ${iface}'s segment (answered ${res?.via ?? 'a probe'}); pick another AUTOCONFIG_TRANSIT_ADDRESS`;
      return true;
    },
    bindTransit: bindTransitAddress,
    persistTransit: async (iface, ip, prefix) =>
      (await persistNetplanFile(AUTOCONFIG_TRANSIT_NETPLAN_FILE, transitNetplanDropIn(iface, ip, prefix))).warning,
    createDummy: (name, ip, prefix) => createDummyInterface(name, ip, prefix, true),
    deleteDummy: deleteDummyInterface,
    dummyPersisted: name => fs.existsSync(dummyNetdevPath(name)) && fs.existsSync(dummyNetworkPath(name)),
    releaseL2: async (m): Promise<number> => {
      let n = 0;
      for (const ip of m.allAddresses) {
        try { await unbindAddress(m.interfaceName, ip, m.prefix); n++; } catch { /* already gone */ }
      }
      if (removeNetplanDropIn(AUTOCONFIG_NETPLAN_FILE)) log(`removed the L2 netplan drop-in ${AUTOCONFIG_NETPLAN_FILE}`);
      return n;
    },
    applyOspf: (desired, mgmt, withdraw) => applyAutoconfigOspf(desired, mgmt, readUePools(), withdraw, log),
    writeManifest,
  };
}
