// The bootstrap runs MongoDB as the mongo:4.4 container on every host. It
// used to install a host mongod whenever the CPU had AVX, so one release
// produced two different deployments depending on the hypervisor (found on a
// fresh VM that came up with host mongod while the reference host runs the
// container).
import * as fs from 'fs';
import * as path from 'path';

const script = fs.readFileSync(path.join(__dirname, '../../../../../backup-restore/bootstrap-fresh-host.sh'), 'utf-8');
const code = script.split('\n').filter(l => !l.trimStart().startsWith('#')).join('\n');

describe('bootstrap MongoDB path', () => {
  it('never decides the MongoDB deployment from the CPU', () => {
    expect(code).not.toMatch(/avx/i);
    expect(code).not.toMatch(/MONGO_MODE/);
  });

  it('never installs a host mongod or the Open5GS PPA', () => {
    expect(code).not.toMatch(/mongodb-org/);
    expect(code).not.toMatch(/ppa:open5gs/);
  });

  it('starts the MongoDB container', () => {
    expect(code).toMatch(/mongo_docker.*docker compose -f docker-compose-basic\.yaml up -d/);
  });
});
