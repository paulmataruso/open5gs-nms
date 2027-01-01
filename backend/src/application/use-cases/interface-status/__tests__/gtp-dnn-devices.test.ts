import { upfDnnDevices } from '../gtp-bandwidth';

// upf.yaml's session list on a stock host with the IMS module configured: the
// catch-all data pool (and its IPv6 half) name no tun device.
const STOCK_WITH_IMS = [
  { subnet: '10.45.0.0/16', gateway: '10.45.0.1' },
  { subnet: '2001:db8:cafe::/48', gateway: '2001:db8:cafe::1' },
  { subnet: '10.46.0.0/24', gateway: '10.46.0.1', dnn: 'ims', dev: 'ogstun2' },
];

describe('UPF DNN -> tun device discovery', () => {
  it('counts the dev-less catch-all pool on ogstun as internet', () => {
    // Skipping it made a real 30 MB download read 0 Mbps in Traffic History.
    expect(upfDnnDevices(STOCK_WITH_IMS)).toEqual([
      { dnn: 'internet', dev: 'ogstun' },
      { dnn: 'ims', dev: 'ogstun2' },
    ]);
  });
  it('counts a device once even when IPv4 and IPv6 entries share it', () => {
    expect(upfDnnDevices([{ dnn: 'internet', dev: 'ogstun' }, { dnn: 'internet', dev: 'ogstun' }])).toHaveLength(1);
  });
  it('keeps an explicitly named DNN and device', () => {
    expect(upfDnnDevices([{ dnn: 'iot', dev: 'ogstun3' }])).toEqual([{ dnn: 'iot', dev: 'ogstun3' }]);
  });
  it('tolerates a missing or malformed list', () => {
    expect(upfDnnDevices(undefined)).toEqual([]);
    expect(upfDnnDevices([null, 'x'])).toEqual([]);
  });
});
