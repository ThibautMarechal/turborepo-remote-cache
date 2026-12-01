import { getStorageLimitConfig, parseSize, StorageLimitStrategy } from './storageLimit';

describe('parseSize', () => {
  it('parses plain bytes', () => {
    expect(parseSize('1024')).toBe(1024);
  });
  it('parses units case insensitively', () => {
    expect(parseSize('1KB')).toBe(1024);
    expect(parseSize('10 mb')).toBe(10 * 1024 ** 2);
    expect(parseSize('2G')).toBe(2 * 1024 ** 3);
    expect(parseSize('1.5TiB')).toBe(1.5 * 1024 ** 4);
  });
  it('rejects invalid values', () => {
    expect(() => parseSize('abc')).toThrow();
    expect(() => parseSize('10XB')).toThrow();
    expect(() => parseSize('-5GB')).toThrow();
  });
});

describe('getStorageLimitConfig', () => {
  it('is unlimited and blocking by default', () => {
    expect(getStorageLimitConfig({})).toEqual({ maxSize: null, strategy: StorageLimitStrategy.BLOCK });
  });
  it('reads the max size and strategy', () => {
    expect(getStorageLimitConfig({ STORAGE_MAX_SIZE: '5GB', STORAGE_MAX_SIZE_STRATEGY: 'EVICT' })).toEqual({
      maxSize: 5 * 1024 ** 3,
      strategy: StorageLimitStrategy.EVICT,
    });
  });
  it('rejects an invalid strategy', () => {
    expect(() => getStorageLimitConfig({ STORAGE_MAX_SIZE_STRATEGY: 'whatever' })).toThrow();
  });
  it('rejects a zero size', () => {
    expect(() => getStorageLimitConfig({ STORAGE_MAX_SIZE: '0' })).toThrow();
  });
});
