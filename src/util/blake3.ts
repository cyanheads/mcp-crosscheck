/**
 * @file src/util/blake3.ts
 * The BLAKE3 hash (unkeyed, 32 bytes), which Node 22's `node:crypto` lacks. It
 * hashes tool names, as Goose does (src/adapters/goose.ts), so it is written for
 * clarity over speed.
 */

const CHUNK_BYTES = 1024;
const BLOCK_BYTES = 64;
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const IV = Uint32Array.of(
  0x6a09e667,
  0xbb67ae85,
  0x3c6ef372,
  0xa54ff53a,
  0x510e527f,
  0x9b05688c,
  0x1f83d9ab,
  0x5be0cd19,
);
const ROUNDS = 7;
/** Where each message word of the next round comes from in this one. */
const PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
/** The state words each of a round's eight mixes works on: the columns, then the diagonals. */
const MIXES = [
  [0, 4, 8, 12],
  [1, 5, 9, 13],
  [2, 6, 10, 14],
  [3, 7, 11, 15],
  [0, 5, 10, 15],
  [1, 6, 11, 12],
  [2, 7, 8, 13],
  [3, 4, 9, 14],
] as const;

const word = (words: Uint32Array, index: number) => words[index] as number;
const rotateRight = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

/** BLAKE3's compression function, cut to the eight words a chaining value or a 32-byte hash needs. */
function compress(
  chaining: Uint32Array,
  block: Uint32Array,
  { chunk, flags, length }: { chunk: number; flags: number; length: number },
): Uint32Array {
  // The zero is the high word of the chunk counter, which only an input past 4 TiB needs.
  const state = Uint32Array.of(...chaining, ...IV.subarray(0, 4), chunk, 0, length, flags);
  let message = block;
  for (let round = 0; round < ROUNDS; round += 1) {
    for (const [mix, [a, b, c, d]] of MIXES.entries()) {
      for (const [half, turnD, turnB] of [
        [0, 16, 12],
        [1, 8, 7],
      ] as const) {
        state[a] = word(state, a) + word(state, b) + word(message, 2 * mix + half);
        state[d] = rotateRight(word(state, d) ^ word(state, a), turnD);
        state[c] = word(state, c) + word(state, d);
        state[b] = rotateRight(word(state, b) ^ word(state, c), turnB);
      }
    }
    const previous = message;
    message = Uint32Array.from(PERMUTATION, (from) => word(previous, from));
  }
  return state.slice(0, 8).map((value, index) => value ^ word(state, index + 8));
}

/** The chaining value of the subtree over `input`, whose first chunk is number `chunk`. `root` is ROOT for the whole input, else 0. */
function subtree(input: Uint8Array, chunk: number, root: number): Uint32Array {
  if (input.length > CHUNK_BYTES) {
    // The left side takes the largest power of two of whole chunks that leaves the right side something.
    const split = 2 ** (31 - Math.clz32(input.length - 1));
    const block = Uint32Array.of(
      ...subtree(input.subarray(0, split), chunk, 0),
      ...subtree(input.subarray(split), chunk + split / CHUNK_BYTES, 0),
    );
    return compress(IV, block, {
      chunk: 0,
      flags: PARENT | root,
      length: BLOCK_BYTES,
    });
  }
  let chaining: Uint32Array = IV;
  // An empty input is still one empty block.
  const blocks = Math.max(1, Math.ceil(input.length / BLOCK_BYTES));
  for (let index = 0; index < blocks; index += 1) {
    const bytes = input.subarray(index * BLOCK_BYTES, (index + 1) * BLOCK_BYTES);
    const padded = new Uint8Array(BLOCK_BYTES);
    padded.set(bytes);
    const view = new DataView(padded.buffer);
    const last = index === blocks - 1;
    chaining = compress(
      chaining,
      Uint32Array.from({ length: 16 }, (_, at) => view.getUint32(at * 4, true)),
      {
        chunk,
        flags: (index === 0 ? CHUNK_START : 0) | (last ? CHUNK_END | root : 0),
        length: bytes.length,
      },
    );
  }
  return chaining;
}

/** The BLAKE3 hash of `input`, unkeyed, as 64 hex digits. */
export function blake3Hex(input: Uint8Array): string {
  const hash = new DataView(new ArrayBuffer(32));
  for (const [index, value] of subtree(input, 0, ROOT).entries()) {
    hash.setUint32(index * 4, value, true);
  }
  return Buffer.from(hash.buffer).toString('hex');
}
