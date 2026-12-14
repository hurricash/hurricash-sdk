import { bytesToHex, DEPTH, empty, fixed, parent, recoverRoot } from './index.ts';

/** Derive one witness while reading a finalized pool in order. Retains one partial subtree per level. */
export class WitnessBuilder {
  private readonly frontier: (Uint8Array | undefined)[] = Array(DEPTH + 1);
  private readonly siblings: (Uint8Array | undefined)[] = Array(DEPTH);
  private position = 0;
  private target = -1;
  private closed = false;
  private readonly commitment: Uint8Array;
  constructor(commitment: Uint8Array) {
    this.commitment = fixed(commitment, 48);
  }
  append(leaf: Uint8Array) {
    if (this.closed || this.position >= 2 ** DEPTH)
      throw new Error('The commitment tree is full or closed.');
    fixed(leaf, 48);
    if (this.commitment.every((v, i) => leaf[i] === v)) {
      if (this.target >= 0) throw new Error('Duplicate commitment in the finalized tree.');
      this.target = this.position;
    }
    this.push(0, leaf);
  }
  private push(level: number, value: Uint8Array) {
    let width = 2 ** level;
    const end = this.position + width;
    while (this.frontier[level]) {
      const left = this.frontier[level]!;
      if (this.target >= end - 2 * width && this.target < end && this.target >= 0)
        this.siblings[level] = this.target < end - width ? value : left;
      this.frontier[level] = undefined;
      value = parent(left, value);
      level++;
      width *= 2;
    }
    this.frontier[level] = value;
    this.position = end;
  }
  finish(expectedRoot: string) {
    if (this.closed || this.target < 0)
      throw new Error('Your deposit is outside this finalized tree.');
    this.closed = true;
    const count = this.position;
    while (this.position < 2 ** DEPTH) {
      const width = this.position & -this.position;
      this.push(Math.log2(width), empty[Math.log2(width)]);
    }
    const path = Array.from({ length: DEPTH }, (_, i) => {
      const sibling = this.siblings[i];
      if (!sibling) throw new Error('Incomplete membership path.');
      return sibling;
    });
    if (
      bytesToHex(this.frontier[DEPTH]!) !== expectedRoot ||
      bytesToHex(recoverRoot(this.commitment, this.target, path)) !== expectedRoot
    )
      throw new Error('The finalized root changed. Refresh and try again.');
    return { index: this.target, count, path };
  }
}
