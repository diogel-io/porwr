import { describe, it, expect } from 'vitest';

import {
  blobAddress,
  galleryImages,
  isBlossomListErrorCode,
  isSha256Hex,
  parseBlobDescriptor,
  parseBlobList,
  type BlossomBlob,
} from '@/services/blossom-blobs';

/** What the Media gallery keeps of a server's list, and where its thumbnails load from (porwr#483). */

const hash = (n: number) => n.toString(16).padStart(64, '0');
const blob = (n: number, type = 'image/png', uploaded = 1_700_000_000 + n): BlossomBlob => ({
  sha256: hash(n),
  type,
  size: 100,
  uploaded,
});

describe('parseBlobDescriptor', () => {
  it('keeps the hash, type, size and upload time, and nothing else', () => {
    expect(
      parseBlobDescriptor({
        url: 'https://cdn.elsewhere.example/x.png',
        sha256: hash(1),
        size: 184_000,
        type: ' Image/PNG ',
        uploaded: 1_765_500_000,
        nip94: [['m', 'image/png']],
      }),
    ).toEqual({ sha256: hash(1), type: 'image/png', size: 184_000, uploaded: 1_765_500_000 });
  });

  it.each([
    ['no hash', { size: 1, type: 'image/png', uploaded: 1 }],
    ['an uppercase hash', { sha256: 'A'.repeat(64), size: 1, type: 'image/png', uploaded: 1 }],
    ['a short hash', { sha256: 'a'.repeat(63), size: 1, type: 'image/png', uploaded: 1 }],
    ['a size as text', { sha256: hash(1), size: '1', type: 'image/png', uploaded: 1 }],
    ['a negative size', { sha256: hash(1), size: -1, type: 'image/png', uploaded: 1 }],
    ['a fractional upload time', { sha256: hash(1), size: 1, type: 'image/png', uploaded: 1.5 }],
    ['no type', { sha256: hash(1), size: 1, uploaded: 1 }],
    ['an overlong type', { sha256: hash(1), size: 1, type: 'x'.repeat(256), uploaded: 1 }],
    ['an array', [hash(1)]],
    ['null', null],
  ])('drops a descriptor with %s', (_name, value) => {
    expect(parseBlobDescriptor(value)).toBeNull();
  });
});

describe('parseBlobList', () => {
  it('keeps well-formed descriptors in the server order', () => {
    expect(parseBlobList([blob(2), { sha256: 'bad' }, blob(1)])).toEqual([blob(2), blob(1)]);
  });

  it('reads anything that is not an array as empty', () => {
    expect(parseBlobList({ blobs: [blob(1)] })).toEqual([]);
    expect(parseBlobList('[]')).toEqual([]);
  });
});

describe('galleryImages', () => {
  it('keeps images only', () => {
    const images = galleryImages([
      blob(1),
      blob(2, 'video/mp4'),
      blob(3, 'audio/mpeg'),
      blob(4, 'application/pdf'),
      blob(5, 'image/webp'),
    ]);

    expect(images.map((image) => image.sha256)).toEqual([hash(5), hash(1)]);
  });

  it('puts the newest first, keeping the server order for the same second', () => {
    const images = galleryImages([
      blob(1, 'image/png', 10),
      blob(2, 'image/png', 30),
      blob(3, 'image/png', 30),
    ]);

    expect(images.map((image) => image.sha256)).toEqual([hash(2), hash(3), hash(1)]);
  });

  it('shows each hash once', () => {
    expect(galleryImages([blob(1), blob(1), blob(2)])).toHaveLength(2);
  });
});

describe('blobAddress', () => {
  it('builds the address from the configured server and the hash', () => {
    expect(blobAddress('https://Blossom.Example.com/', hash(1))).toBe(
      `https://blossom.example.com/${hash(1)}`,
    );
  });

  it('keeps a server path', () => {
    expect(blobAddress('https://media.example.org/blossom', hash(1))).toBe(
      `https://media.example.org/blossom/${hash(1)}`,
    );
  });

  it.each(['http://blossom.example.com', 'not a url', ''])(
    'builds nothing for the server %j',
    (server) => {
      expect(blobAddress(server, hash(1))).toBeNull();
    },
  );

  it('builds nothing for a malformed hash', () => {
    expect(blobAddress('https://blossom.example.com', '../admin')).toBeNull();
  });
});

describe('codes and hashes', () => {
  it('recognises the list error codes', () => {
    expect(isBlossomListErrorCode('unsupported')).toBe(true);
    expect(isBlossomListErrorCode('Server exploded')).toBe(false);
  });

  it('accepts a lowercase 64-character hex hash only', () => {
    expect(isSha256Hex(hash(1))).toBe(true);
    expect(isSha256Hex(hash(1).toUpperCase().replace(/0/g, 'A'))).toBe(false);
    expect(isSha256Hex(42)).toBe(false);
  });
});
