import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { toFileKey } from '@/utils/file-key';
import { BadRequestException } from '@nestjs/common';
import { StorageService } from './storage.service';

const ROUND_TRIP_KEYS = [
  'k___WNS-LARS&-LICM.pdf',
  'k___a#b.pdf',
  'k___100%.pdf',
  'k___(1) é.pdf',
];

describe('StorageService.get', () => {
  let dir: string;
  let siblingDir: string;
  let service: StorageService;
  let logger: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
    siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-sibling-'));
    for (const name of ['k___po.pdf', ...ROUND_TRIP_KEYS]) {
      fs.writeFileSync(path.join(dir, name), 'x');
    }
    const config = {
      get: (key: string) =>
        ({ FILES_PATH: dir, APP_URL: 'http://api.test/' })[key],
    };
    logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    service = new StorageService(config as any, logger as any);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(siblingDir, { recursive: true, force: true });
  });

  it('builds an encoded API URL for a stored key', () => {
    expect(service.get('k___po.pdf')).toBe(
      'http://api.test/v1/files/k___po.pdf',
    );
    expect(service.get('k___a#b.pdf')).toBe(
      'http://api.test/v1/files/k___a%23b.pdf',
    );
    expect(service.get('k___WNS-LARS&-LICM.pdf')).toBe(
      'http://api.test/v1/files/k___WNS-LARS%26-LICM.pdf',
    );
  });

  it.each(ROUND_TRIP_KEYS)(
    'round-trips the key through the link: %s',
    (key) => {
      const link = service.get(key);
      expect(link).not.toBeNull();
      expect(toFileKey(link)).toBe(key);
    },
  );

  it('re-anchors a legacy frontend URL to the API when the file exists', () => {
    expect(service.get('http://10.0.77.201:3000/v1/files/k___po.pdf')).toBe(
      'http://api.test/v1/files/k___po.pdf',
    );
  });

  it('keeps the API link for a missing file and warns, never returns null', () => {
    expect(service.get('k___missing.pdf')).toBe(
      'http://api.test/v1/files/k___missing.pdf',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('k___missing.pdf'),
      'StorageService',
    );
  });

  it('keeps the API link for a legacy URL whose file is missing', () => {
    expect(
      service.get('http://10.0.77.201:3000/v1/files/k___missing.pdf'),
    ).toBe('http://api.test/v1/files/k___missing.pdf');
  });

  it('returns null for an empty key', () => {
    expect(service.get('')).toBeNull();
    expect(service.get('http://h/v1/files/')).toBeNull();
  });

  it('returns null when the path is not a regular file', () => {
    fs.mkdirSync(path.join(dir, 'k___folder'));
    expect(service.get('k___folder')).toBeNull();
    expect(service.get('.')).toBeNull();
  });

  it('returns null for a key that escapes the folder', () => {
    // A real file one level up, in a sibling folder, reachable via ../
    const sibling = path.basename(siblingDir);
    fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'x');
    expect(fs.existsSync(path.join(dir, '..', sibling, 'secret.txt'))).toBe(
      true,
    );

    expect(
      service.get(`http://x/v1/files/..%2F${sibling}%2Fsecret.txt`),
    ).toBeNull();
    expect(service.get(`../${sibling}/secret.txt`)).toBeNull();
    expect(service.get('http://x/v1/files/..%2F..%2Fetc%2Fpasswd')).toBeNull();
  });

  it('returns null for a key containing a backslash', () => {
    fs.writeFileSync(path.join(dir, 'k___a\\b.pdf'), 'x');
    expect(service.get('k___a\\b.pdf')).toBeNull();
    expect(service.get('http://x/v1/files/k___a%5Cb.pdf')).toBeNull();
  });

  it('returns foreign absolute URLs unchanged', () => {
    expect(service.get('https://drive.example.com/file/1')).toBe(
      'https://drive.example.com/file/1',
    );
  });
});

describe('StorageService.delete and uploadFile', () => {
  let dir: string;
  let siblingDir: string;
  let service: StorageService;
  let logger: { log: jest.Mock; error: jest.Mock };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
    siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-sibling-'));
    fs.writeFileSync(path.join(dir, 'k___po.pdf'), 'x');
    const config = {
      get: (key: string) =>
        ({ FILES_PATH: dir, APP_URL: 'http://api.test/' })[key],
    };
    logger = { log: jest.fn(), error: jest.fn() };
    service = new StorageService(config as any, logger as any);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(siblingDir, { recursive: true, force: true });
  });

  it('delete does not remove a file outside the folder', () => {
    const sibling = path.basename(siblingDir);
    const target = path.join(siblingDir, 'secret.txt');
    fs.writeFileSync(target, 'x');

    service.delete(`http://h/v1/files/..%2F${sibling}%2Fsecret.txt`);
    expect(fs.existsSync(target)).toBe(true);

    service.delete(`../${sibling}/secret.txt`);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('delete removes a stored key inside the folder', () => {
    service.delete('k___po.pdf');
    expect(fs.existsSync(path.join(dir, 'k___po.pdf'))).toBe(false);
  });

  it('uploadFile rejects an unsafe name and writes nothing outside the folder', async () => {
    const outside = path.join(dir, '..', 'evil.pdf');
    expect(fs.existsSync(outside)).toBe(false);

    await expect(
      service.uploadFile({ buffer: Buffer.from('x') } as any, '../evil.pdf'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fs.existsSync(outside)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['k___po.pdf']);
  });

  it('uploadFile writes a normal name into the folder', async () => {
    const name = await service.uploadFile(
      { buffer: Buffer.from('hello') } as any,
      'k___ok.pdf',
    );
    expect(name).toBe('k___ok.pdf');
    expect(fs.readFileSync(path.join(dir, 'k___ok.pdf'), 'utf8')).toBe('hello');
  });
});
