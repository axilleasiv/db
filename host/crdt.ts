/**
 * PN-Counter (Positive-Negative Counter) State-based CRDT.
 * Υποστηρίζει ταυτόχρονες αυξήσεις και μειώσεις σε πολλούς κόμβους χωρίς coordination.
 */
export class PNCounter {
  readonly nodeId: string;
  private readonly p = new Map<string, number>(); // Increments ανά κόμβο
  private readonly n = new Map<string, number>(); // Decrements ανά κόμβο

  constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  increment(amount = 1): void {
    if (amount < 0)
      throw new Error("Χρησιμοποίησε decrement() για αρνητικές τιμές.");
    this.p.set(this.nodeId, (this.p.get(this.nodeId) ?? 0) + amount);
  }

  decrement(amount = 1): void {
    if (amount < 0) throw new Error("Το amount πρέπει να είναι μη αρνητικό.");
    this.n.set(this.nodeId, (this.n.get(this.nodeId) ?? 0) + amount);
  }

  /** Η συνολική τιμή του μετρητή: Σ(P) - Σ(N) */
  value(): number {
    let sumP = 0;
    let sumN = 0;
    for (const v of this.p.values()) sumP += v;
    for (const v of this.n.values()) sumN += v;
    return sumP - sumN;
  }

  /**
   * Αυτόματο Merge (Commutative, Associative, Idempotent):
   * Κρατάει το max() ανά nodeId τόσο για το P όσο και για το N.
   */
  merge(other: PNCounter): void {
    for (const [id, count] of other.p.entries()) {
      this.p.set(id, Math.max(this.p.get(id) ?? 0, count));
    }
    for (const [id, count] of other.n.entries()) {
      this.n.set(id, Math.max(this.n.get(id) ?? 0, count));
    }
  }

  snapshot(): { p: Record<string, number>; n: Record<string, number> } {
    return {
      p: Object.fromEntries(this.p.entries()),
      n: Object.fromEntries(this.n.entries()),
    };
  }
}

/**
 * OR-Set (Observed-Remove Set) State-based CRDT με Add-Wins semantics.
 * Κάθε προσθήκη στοιχείου παράγει ένα μοναδικό tag ("nodeId:seq").
 * Ένα στοιχείο ανήκει στο σύνολο αν έχει έστω και ένα ενεργό tag που ΔΕΝ είναι στα tombstones.
 */
export class ORSet<T extends string = string> {
  readonly nodeId: string;
  private seq = 0;

  // element -> Set από μοναδικά add-tags που έχουν παρατηρηθεί
  private readonly adds = new Map<T, Set<string>>();
  // Set από tags που έχουν διαγραφεί (tombstones)
  private readonly tombstones = new Set<string>();

  constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  /** Προσθέτει στοιχείο με νέο μοναδικό tag */
  add(element: T): string {
    const tag = `${this.nodeId}:${++this.seq}`;
    let tags = this.adds.get(element);
    if (!tags) {
      tags = new Set<string>();
      this.adds.set(element, tags);
    }
    tags.add(tag);
    return tag;
  }

  /**
   * Αφαιρεί το στοιχείο προσθέτοντας στα tombstones ΜΟΝΟ τα tags
   * που έχει ήδη παρατηρήσει αυτός ο κόμβος (Observed-Remove).
   */
  remove(element: T): void {
    const tags = this.adds.get(element);
    if (!tags) return;
    for (const tag of tags) {
      this.tombstones.add(tag);
    }
  }

  /** Επιστρέφει true αν υπάρχει έστω 1 tag του στοιχείου που δεν έχει διαγραφεί */
  has(element: T): boolean {
    const tags = this.adds.get(element);
    if (!tags) return false;
    for (const tag of tags) {
      if (!this.tombstones.has(tag)) return true;
    }
    return false;
  }

  /** Επιστρέφει τα ενεργά στοιχεία του συνόλου (ταξινομημένα για εύκολη σύγκριση) */
  values(): T[] {
    const result: T[] = [];
    for (const element of this.adds.keys()) {
      if (this.has(element)) result.push(element);
    }
    return result.sort();
  }

  /**
   * Αυτόματο Merge:
   * Ένωση (Union) όλων των adds και ένωση όλων των tombstones.
   */
  merge(other: ORSet<T>): void {
    for (const [element, otherTags] of other.adds.entries()) {
      let localTags = this.adds.get(element);
      if (!localTags) {
        localTags = new Set<string>();
        this.adds.set(element, localTags);
      }
      for (const tag of otherTags) {
        localTags.add(tag);
      }
    }

    for (const deadTag of other.tombstones) {
      this.tombstones.add(deadTag);
    }
  }
}
