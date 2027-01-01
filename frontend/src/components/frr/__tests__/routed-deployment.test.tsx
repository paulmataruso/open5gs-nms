import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  EMPTY_ROUTED_FORM, validateRoutedForm, toRoutedRequest, formFromOverrides,
} from '../routed-deployment-form';

const preview = vi.fn();
const start = vi.fn();
const status = vi.fn();
vi.mock('../../../api/autoconfig', () => ({
  autoconfigApi: { preview: (b: unknown) => preview(b), start: (b: unknown) => start(b), status: () => status() },
}));
vi.mock('../../../api/frr', () => ({
  frrApi: { interfaces: () => Promise.resolve({ interfaces: [{ name: 'ens18', addresses: ['172.16.0.50/24'], isMgmt: true }], mgmtInterface: 'ens18' }) },
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { RoutedDeploymentTab } from '../RoutedDeploymentTab';

const form = { ...EMPTY_ROUTED_FORM, managementInterface: 'ens18', serviceSubnet: '10.0.75.0/24' };

describe('routed deployment form helpers', () => {
  it('accepts the single-NIC defaults', () => {
    expect(validateRoutedForm(form)).toEqual({});
  });

  it('catches obvious typos before a round trip', () => {
    expect(validateRoutedForm({ ...form, serviceSubnet: '10.0.75.0' }).serviceSubnet).toBeTruthy();
    expect(validateRoutedForm({ ...form, serviceSubnet: '10.0.0.0/8' }).serviceSubnet).toBeTruthy();
    expect(validateRoutedForm({ ...form, ospfPriority: '256' }).ospfPriority).toBeTruthy();
    expect(validateRoutedForm({ ...form, mcc: '001' }).mnc).toBeTruthy();
    expect(validateRoutedForm({ ...form, singleNic: false }).transitInterface).toBeTruthy();
    expect(validateRoutedForm({ ...form, singleNic: false, transitInterface: 'ens18' }).transitInterface).toMatch(/management/);
  });

  it('builds the request body, leaving empty optional fields out and no transit interface in single-NIC mode', () => {
    expect(toRoutedRequest({ ...form, transitInterface: 'ens19', mcc: '001', mnc: '01' })).toEqual({
      mode: 'l3', serviceSubnet: '10.0.75.0/24', singleNic: true, managementInterface: 'ens18',
      ospfArea: '0', ospfPriority: '0', mcc: '001', mnc: '01',
    });
  });

  it('pre-fills from what a previous page run recorded', () => {
    const f = formFromOverrides({ AUTOCONFIG_SERVICE_SUBNET: '10.0.80.0/24', AUTOCONFIG_L3_SINGLE_NIC: 'false', AUTOCONFIG_TRANSIT_INTERFACE: 'ens19', AUTOCONFIG_MNC: '01', AUTOCONFIG_MCC: '001' }, form);
    expect(f).toMatchObject({ serviceSubnet: '10.0.80.0/24', singleNic: false, transitInterface: 'ens19', mcc: '001', mnc: '01', managementInterface: 'ens18' });
  });
});

describe('RoutedDeploymentTab', () => {
  beforeEach(() => {
    preview.mockReset(); start.mockReset();
    status.mockReset().mockResolvedValue({ run: { status: 'idle', phases: [], errors: [] }, manifest: null });
  });

  it('pre-fills the management interface, previews the allocation, and only then allows Run', async () => {
    preview.mockResolvedValue({
      ok: true, errors: [],
      plan: {
        interfaceName: 'ens18', services: [{ key: 'amfNgap', label: 'AMF NGAP', ports: '', ip: '10.0.75.1' }],
        secgwPool: ['10.0.75.248', '10.0.75.249', '10.0.75.254', '10.0.75.255'], secgwPoolCidr: '10.0.75.248/29',
        l3: {
          serviceSubnet: '10.0.75.0/24', singleNic: true,
          interfaces: [{ key: 'amfNgap', name: 'dummy-amf', ip: '10.0.75.1', prefix: 32 }, { key: 'secgwPool', name: 'dummy-secgwpool', ip: '10.0.75.248', prefix: 29 }],
          transit: { interfaceName: 'ens18', address: '172.16.0.50', prefix: 24, bindAddress: false, network: '172.16.0.0/24' },
          ospf: { routerId: '172.16.0.50', area: '0', priority: 0 }, advertised: [],
        },
      },
      ospf: { stanza: [], decision: { method: 'fresh', refusals: [] }, withdraw: [] },
    });
    render(<RoutedDeploymentTab />);
    const mgmt = await screen.findByLabelText('Management interface') as HTMLSelectElement;
    await waitFor(() => expect(mgmt.value).toBe('ens18'));
    const run = screen.getByRole('button', { name: /Run/ });
    expect(run).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Service subnet'), { target: { value: '10.0.75.0/24' } });
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    await screen.findByText('Ready to run');
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ mode: 'l3', serviceSubnet: '10.0.75.0/24', singleNic: true, managementInterface: 'ens18' }));
    expect(screen.getByText('dummy-amf')).toBeInTheDocument();
    expect(screen.getByText(/the management interface, unchanged/)).toBeInTheDocument();
    expect(run).not.toBeDisabled();
  });

  it('does not call the backend with an invalid subnet', async () => {
    render(<RoutedDeploymentTab />);
    await screen.findByLabelText('Management interface');
    fireEvent.change(screen.getByLabelText('Service subnet'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    expect(await screen.findByText(/Give a network\/prefix/)).toBeInTheDocument();
    expect(preview).not.toHaveBeenCalled();
  });
});
