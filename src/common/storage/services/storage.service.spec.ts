import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StorageService } from './storage.service';

describe('StorageService.get', () => {
  let dir: string;
  let service: StorageService;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
    for (const name of ['k___po.pdf', 'k___WNS-LARS&-LICM.pdf', 'k___a#b.pdf']) {
      fs.writeFileSync(path.join(dir, name), 'x');
    }
    const config = {
      get: (key: string) =>
        ({ FILES_PATH: dir, APP_URL: 'http://api.test/' })[key],
    };
    const logger = { log: jest.fn(), error: jest.fn() };
    service = new StorageService(config as any, logger as any);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('builds an encoded API URL for a stored key', () => {
    expect(service.get('k___po.pdf')).toBe('http://api.test/v1/files/k___po.pdf');
    expect(service.get('k___a#b.pdf')).toBe('http://api.test/v1/files/k___a%23b.pdf');
    expect(service.get('k___WNS-LARS&-LICM.pdf')).toBe(
      'http://api.test/v1/files/k___WNS-LARS%26-LICM.pdf',
    );
  });

  it('re-anchors a legacy frontend URL to the API when the file exists', () => {
    expect(service.get('http://10.0.77.201:3000/v1/files/k___po.pdf')).toBe(
      'http://api.test/v1/files/k___po.pdf',
    );
  });

  it('returns null for a missing file or a key that escapes the folder', () => {
    expect(service.get('k___missing.pdf')).toBeNull();
    expect(service.get('http://x/v1/files/..%2F..%2Fetc%2Fpasswd')).toBeNull();
  });

  it('returns foreign absolute URLs unchanged', () => {
    expect(service.get('https://drive.example.com/file/1')).toBe(
      'https://drive.example.com/file/1',
    );
  });
});
