/**
 * The Blossom servers the server browser lists before any are discovered (porwr#497).
 *
 * Every entry must be `https:` and written as `normalizeBlossomServer` serialises it.
 */
export const BLOSSOM_SEEDS: readonly string[] = [
  'https://blossom.primal.net',
  'https://blossom.band',
  'https://threenine.blossom.band',
];
