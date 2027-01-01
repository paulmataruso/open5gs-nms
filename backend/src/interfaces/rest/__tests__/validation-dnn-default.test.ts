import { sessionDnns } from '../validation-controller';

// smf.yaml's `session` list as it stands on a stock Open5GS host after the IMS
// module has been configured: the catch-all data pool carries no `dnn` key.
const STOCK_WITH_IMS = [
  { subnet: '10.45.0.0/16', gateway: '10.45.0.1' },
  { subnet: '2001:db8:cafe::/48', gateway: '2001:db8:cafe::1' },
  { subnet: '10.46.0.0/24', gateway: '10.46.0.1', dnn: 'ims' },
];

describe('UE Validation default DNN', () => {
  it('a dnn-less catch-all pool is the internet DNN and is preferred over ims', () => {
    expect(sessionDnns(STOCK_WITH_IMS)[0]).toBe('internet');
    expect(sessionDnns(STOCK_WITH_IMS)).toEqual(['internet', 'ims']);
  });
  it('ims is never the default even when it is listed first', () => {
    expect(sessionDnns([{ dnn: 'ims' }, { dnn: 'internet' }])).toEqual(['internet', 'ims']);
  });
  it('an explicitly named data DNN keeps its position', () => {
    expect(sessionDnns([{ dnn: 'internet' }, { dnn: 'ims' }, { dnn: 'iot' }])).toEqual(['internet', 'iot', 'ims']);
  });
  it('no sessions at all still yields internet', () => {
    expect(sessionDnns([])).toEqual(['internet']);
  });
});
