/**
 * Memory-efficient Bit-Array Bloom Filter with Kirsch-Mitzenmacher double hashing
 * (FNV-1a 32-bit + DJB2/Murmur-mix 32-bit).
 *
 * Used to reject non-existent SKU codes, product IDs, and order numbers at O(k)
 * before touching Redis or MySQL — primary line of defense against Cache Penetration.
 */
export class BloomFilter {
  private readonly sizeBits: number;
  private readonly numHashes: number;
  private bits: Uint8Array;
  private itemCount = 0;

  constructor(expectedItems = 50_000, falsePositiveRate = 0.005) {
    const m = Math.ceil((-expectedItems * Math.log(falsePositiveRate)) / (Math.LN2 * Math.LN2));
    const k = Math.max(2, Math.round((m / expectedItems) * Math.LN2));
    this.sizeBits = Math.max(4096, m);
    this.numHashes = k;
    this.bits = new Uint8Array(Math.ceil(this.sizeBits / 8));
  }

  private hash1(str: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  private hash2(str: string): number {
    let h = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 0x85ebca6b);
      h ^= h >>> 13;
    }
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return (h >>> 0) || 1;
  }

  public add(key: string): void {
    const h1 = this.hash1(key);
    const h2 = this.hash2(key);
    for (let i = 0; i < this.numHashes; i++) {
      const idx = (h1 + Math.imul(i, h2)) >>> 0;
      const bitPos = idx % this.sizeBits;
      this.bits[bitPos >>> 3] |= 1 << (bitPos & 7);
    }
    this.itemCount += 1;
  }

  public mightContain(key: string): boolean {
    const h1 = this.hash1(key);
    const h2 = this.hash2(key);
    for (let i = 0; i < this.numHashes; i++) {
      const idx = (h1 + Math.imul(i, h2)) >>> 0;
      const bitPos = idx % this.sizeBits;
      if ((this.bits[bitPos >>> 3] & (1 << (bitPos & 7))) === 0) {
        return false;
      }
    }
    return true;
  }

  public rebuild(keys: Iterable<string>): void {
    this.bits = new Uint8Array(Math.ceil(this.sizeBits / 8));
    this.itemCount = 0;
    for (const k of keys) {
      this.add(k);
    }
  }

  public getStats(): { sizeBits: number; numHashes: number; itemCount: number } {
    return {
      sizeBits: this.sizeBits,
      numHashes: this.numHashes,
      itemCount: this.itemCount,
    };
  }
}
