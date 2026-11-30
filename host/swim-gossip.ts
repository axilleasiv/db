// SWIM Gossip Engine & Network Simulator
export type MemberStatus = "ALIVE" | "SUSPECT" | "DEAD";

export interface MemberEntry {
  nodeId: string;
  address: string;
  status: MemberStatus;
  incarnation: number;
  updatedAtTick: number;
}

export interface GossipRumor {
  nodeId: string;
  address: string;
  status: MemberStatus;
  incarnation: number;
}

export type SwimMessage =
  | {
      type: "PING";
      fromId: string;
      fromAddress: string;
      piggyback: GossipRumor[];
    }
  | {
      type: "ACK";
      fromId: string;
      fromAddress: string;
      piggyback: GossipRumor[];
    }
  | {
      type: "PING_REQ";
      fromId: string;
      fromAddress: string;
      targetId: string;
      piggyback: GossipRumor[];
    };

export interface SwimConfig {
  /** Πλήθος μεσαζόντων κόμβων για έμμεσο έλεγχο PING-REQ (προεπιλογή: 3) */
  indirectPeersK?: number;
  /** Πόσα ticks παραμένει ένας κόμβος SUSPECT πριν κηρυχθεί DEAD (προεπιλογή: 8) */
  suspectTimeoutTicks?: number;
  /** Μέγιστος αριθμός φημών που επισυνάπτονται σε κάθε πακέτο (προεπιλογή: 8) */
  maxPiggybackPerMsg?: number;
  /** Συντελεστής λ για το όριο αναμεταδόσεων λ * log2(N + 1) (προεπιλογή: 3) */
  retransmitMult?: number;
  /** Seed για ντετερμινιστικές δοκιμές */
  rngSeed?: number;
}

export interface SwimNodeMetrics {
  directPingsSent: number;
  directPingFailures: number;
  indirectPingReqsSent: number;
  indirectSaves: number;
  refutationsEmitted: number;
}

function statusSeverity(s: MemberStatus): number {
  if (s === "ALIVE") return 0;
  if (s === "SUSPECT") return 1;
  return 2; // DEAD
}

// =====================================================================
// 1. ΕΙΚΟΝΙΚΟ ΔΙΚΤΥΟ ΠΡΟΣΟΜΟΙΩΣΗΣ (Partitions, Asymmetric Drops & Metrics)
// =====================================================================

export class VirtualSwimNetwork {
  private readonly nodes = new Map<string, SwimNode>();
  private readonly crashedNodes = new Set<string>();
  private readonly blockedLinks = new Set<string>(); // "fromId->toId"
  private dropProbability = 0;
  private rngState = 987654321;

  totalMessagesSent = 0;
  totalPiggybackRumorsSent = 0;

  private nextFloat(): number {
    this.rngState ^= this.rngState << 13;
    this.rngState ^= this.rngState >>> 17;
    this.rngState ^= this.rngState << 5;
    return (this.rngState >>> 0) / 4294967296;
  }

  register(node: SwimNode): void {
    this.nodes.set(node.nodeId, node);
  }

  setPacketLoss(probability: number): void {
    this.dropProbability = Math.max(0, Math.min(1, probability));
  }

  /** Μπλοκάρει την επικοινωνία από `fromId` προς `toId` (προαιρετικά και αμφίδρομα) */
  blockLink(fromId: string, toId: string, bidirectional = true): void {
    this.blockedLinks.add(`${fromId}->${toId}`);
    if (bidirectional) {
      this.blockedLinks.add(`${toId}->${fromId}`);
    }
  }

  /** Απομονώνει πλήρως ή «ρίχνει» έναν κόμβο */
  crashNode(nodeId: string): void {
    this.crashedNodes.add(nodeId);
  }

  reviveNode(nodeId: string): void {
    this.crashedNodes.delete(nodeId);
  }

  isCrashed(nodeId: string): boolean {
    return this.crashedNodes.has(nodeId);
  }

  healAll(): void {
    this.blockedLinks.clear();
    this.dropProbability = 0;
  }

  resetStats(): void {
    this.totalMessagesSent = 0;
    this.totalPiggybackRumorsSent = 0;
  }

  private canDeliver(fromId: string, toId: string): boolean {
    if (this.crashedNodes.has(fromId) || this.crashedNodes.has(toId)) {
      return false;
    }
    if (this.blockedLinks.has(`${fromId}->${toId}`)) {
      return false;
    }
    if (this.dropProbability > 0 && this.nextFloat() < this.dropProbability) {
      return false;
    }
    return true;
  }

  /**
   * Παραδίδει ένα μήνυμα (π.χ. PING ή PING_REQ) και επιστρέφει την απάντηση (ACK)
   * αν και οι δύο κατευθύνσεις του καναλιού είναι λειτουργικές.
   */
  sendRpc(
    fromId: string,
    toId: string,
    msg: SwimMessage,
    currentTick: number,
  ): SwimMessage | null {
    const target = this.nodes.get(toId);
    if (!target) return null;

    this.totalMessagesSent++;
    this.totalPiggybackRumorsSent += msg.piggyback.length;

    if (!this.canDeliver(fromId, toId)) {
      return null;
    }

    const reply = target.onMessage(msg, currentTick);
    if (!reply) return null;

    this.totalMessagesSent++;
    this.totalPiggybackRumorsSent += reply.piggyback.length;

    if (!this.canDeliver(toId, fromId)) {
      return null;
    }

    return reply;
  }

  /** Εκτελεί 1 πρωτοκολλικό γύρο (tick) σε όλους τους ενεργούς κόμβους */
  stepClusterTick(tick: number): void {
    for (const node of this.nodes.values()) {
      if (!this.crashedNodes.has(node.nodeId)) {
        node.stepTick(tick);
      }
    }
  }
}

// =====================================================================
// 2. SWIM GOSSIP NODE (Failure Detector + Disseminator + Refutation)
// =====================================================================

interface QueuedRumor {
  rumor: GossipRumor;
  transmitsLeft: number;
}

export class SwimNode {
  readonly nodeId: string;
  readonly address: string;
  private readonly network: VirtualSwimNetwork;

  private readonly indirectPeersK: number;
  private readonly suspectTimeoutTicks: number;
  private readonly maxPiggybackPerMsg: number;
  private readonly retransmitMult: number;

  private incarnation = 0;
  private rngState: number;

  private readonly members = new Map<string, MemberEntry>();
  private readonly suspectSince = new Map<string, number>();
  private readonly rumorQueue = new Map<string, QueuedRumor>();

  private probeOrder: string[] = [];
  private probeCursor = 0;

  readonly metrics: SwimNodeMetrics = {
    directPingsSent: 0,
    directPingFailures: 0,
    indirectPingReqsSent: 0,
    indirectSaves: 0,
    refutationsEmitted: 0,
  };

  constructor(
    nodeId: string,
    address: string,
    network: VirtualSwimNetwork,
    config?: SwimConfig,
  ) {
    this.nodeId = nodeId;
    this.address = address;
    this.network = network;

    this.indirectPeersK = config?.indirectPeersK ?? 3;
    this.suspectTimeoutTicks = config?.suspectTimeoutTicks ?? 8;
    this.maxPiggybackPerMsg = config?.maxPiggybackPerMsg ?? 8;
    this.retransmitMult = config?.retransmitMult ?? 3;
    this.rngState = config?.rngSeed ?? this.hashString(nodeId);

    // Καταχώρηση του εαυτού μας ως ALIVE
    this.members.set(nodeId, {
      nodeId,
      address,
      status: "ALIVE",
      incarnation: 0,
      updatedAtTick: 0,
    });

    this.network.register(this);
  }

  private hashString(str: string): number {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0 || 1;
  }

  private nextRandU32(): number {
    this.rngState ^= this.rngState << 13;
    this.rngState ^= this.rngState >>> 17;
    this.rngState ^= this.rngState << 5;
    return this.rngState >>> 0;
  }

  get currentIncarnation(): number {
    return this.incarnation;
  }

  /**
   * Εισάγει τον κόμβο στο cluster επικοινωνώντας μόνο με έναν γνωστό Seed κόμβο!
   */
  join(seedNodeId: string, seedAddress: string, currentTick = 0): boolean {
    if (seedNodeId === this.nodeId) return true;

    this.members.set(seedNodeId, {
      nodeId: seedNodeId,
      address: seedAddress,
      status: "ALIVE",
      incarnation: 0,
      updatedAtTick: currentTick,
    });

    // Εντάσσουμε τον εαυτό μας στην ουρά epidemic gossip ώστε ο seed να μας διαδώσει
    this.enqueueRumor({
      nodeId: this.nodeId,
      address: this.address,
      status: "ALIVE",
      incarnation: this.incarnation,
    });

    const reply = this.network.sendRpc(
      this.nodeId,
      seedNodeId,
      {
        type: "PING",
        fromId: this.nodeId,
        fromAddress: this.address,
        piggyback: this.selectPiggybackRumors(),
      },
      currentTick,
    );

    if (!reply) return false;
    this.ingestPiggyback(reply.piggyback, currentTick);
    return true;
  }

  private maxTransmissions(): number {
    const n = Math.max(2, this.members.size);
    return Math.max(4, Math.ceil(this.retransmitMult * Math.log2(n + 1)));
  }

  private enqueueRumor(rumor: GossipRumor): void {
    this.rumorQueue.set(rumor.nodeId, {
      rumor: { ...rumor },
      transmitsLeft: this.maxTransmissions(),
    });
  }

  /**
   * Επιλέγει έως `maxPiggybackPerMsg` φήμες δίνοντας προτεραιότητα στις πιο «φρέσκες»
   * (με τα περισσότερα εναπομείναντα transmitsLeft).
   */
  private selectPiggybackRumors(): GossipRumor[] {
    if (this.rumorQueue.size === 0) return [];

    const entries = Array.from(this.rumorQueue.values());
    entries.sort((a, b) => b.transmitsLeft - a.transmitsLeft);

    const selected: GossipRumor[] = [];
    const limit = Math.min(this.maxPiggybackPerMsg, entries.length);

    for (let i = 0; i < limit; i++) {
      const item = entries[i];
      selected.push(item.rumor);
      item.transmitsLeft--;
      if (item.transmitsLeft <= 0) {
        this.rumorQueue.delete(item.rumor.nodeId);
      }
    }

    return selected;
  }

  private ensureSenderAliveIfUnknown(
    fromId: string,
    fromAddress: string,
    currentTick: number,
  ): void {
    if (fromId === this.nodeId) return;
    if (!this.members.has(fromId)) {
      this.applyRumor(
        {
          nodeId: fromId,
          address: fromAddress,
          status: "ALIVE",
          incarnation: 0,
        },
        currentTick,
      );
    }
  }

  private ingestPiggyback(rumors: GossipRumor[], currentTick: number): void {
    for (let i = 0; i < rumors.length; i++) {
      this.applyRumor(rumors[i], currentTick);
    }
  }

  /**
   * Καρδιά της συνέπειας του SWIM: Κανόνες επικράτησης (Dominance) & Lifeguard Self-Refutation.
   */
  private applyRumor(rumor: GossipRumor, currentTick: number): void {
    // 1. Αν κυκλοφορεί φήμη ότι ΕΜΕΙΣ είμαστε SUSPECT ή DEAD -> Άμεση Διάψευση (Refutation)!
    if (rumor.nodeId === this.nodeId) {
      if (rumor.status !== "ALIVE" && rumor.incarnation >= this.incarnation) {
        this.incarnation = rumor.incarnation + 1;
        this.metrics.refutationsEmitted++;

        const selfEntry = this.members.get(this.nodeId)!;
        selfEntry.incarnation = this.incarnation;
        selfEntry.status = "ALIVE";
        selfEntry.updatedAtTick = currentTick;

        this.enqueueRumor({
          nodeId: this.nodeId,
          address: this.address,
          status: "ALIVE",
          incarnation: this.incarnation,
        });
      }
      return;
    }

    const local = this.members.get(rumor.nodeId);

    // 2. Άγνωστος νέος κόμβος
    if (!local) {
      if (rumor.status === "DEAD") return;
      this.members.set(rumor.nodeId, {
        nodeId: rumor.nodeId,
        address: rumor.address,
        status: rumor.status,
        incarnation: rumor.incarnation,
        updatedAtTick: currentTick,
      });
      if (rumor.status === "SUSPECT") {
        this.suspectSince.set(rumor.nodeId, currentTick);
      }
      this.enqueueRumor(rumor);
      return;
    }

    // 3. Σύγκριση Incarnation & Κατάστασης:
    //    - Το DEAD επικρατεί έναντι ALIVE/SUSPECT αν έχει >= incarnation
    //    - Μεγαλύτερο incarnation επικρατεί πάντα (π.χ. Refutation ALIVE inc+1)
    //    - Στο ίδιο incarnation: DEAD > SUSPECT > ALIVE
    let shouldAccept = false;

    if (
      rumor.status === "DEAD" &&
      local.status !== "DEAD" &&
      rumor.incarnation >= local.incarnation
    ) {
      shouldAccept = true;
    } else if (rumor.incarnation > local.incarnation) {
      shouldAccept = true;
    } else if (
      rumor.incarnation === local.incarnation &&
      statusSeverity(rumor.status) > statusSeverity(local.status)
    ) {
      shouldAccept = true;
    }

    if (!shouldAccept) return;

    local.address = rumor.address;
    local.status = rumor.status;
    local.incarnation = rumor.incarnation;
    local.updatedAtTick = currentTick;

    if (rumor.status === "SUSPECT") {
      if (!this.suspectSince.has(rumor.nodeId)) {
        this.suspectSince.set(rumor.nodeId, currentTick);
      }
    } else {
      // Είτε έγινε ALIVE (refutation) είτε έγινε οριστικά DEAD -> καθαρισμός timer!
      this.suspectSince.delete(rumor.nodeId);
    }

    this.enqueueRumor(rumor);
  }

  /**
   * Χειρισμός εισερχόμενων μηνυμάτων PING & PING_REQ.
   */
  onMessage(msg: SwimMessage, currentTick: number): SwimMessage | null {
    this.ensureSenderAliveIfUnknown(msg.fromId, msg.fromAddress, currentTick);
    this.ingestPiggyback(msg.piggyback, currentTick);

    if (msg.type === "PING") {
      return {
        type: "ACK",
        fromId: this.nodeId,
        fromAddress: this.address,
        piggyback: this.selectPiggybackRumors(),
      };
    }

    if (msg.type === "PING_REQ") {
      const targetEntry = this.members.get(msg.targetId);
      if (!targetEntry) return null;

      // Ο μεσάζων κάνει απευθείας PING στον ύποπτο κόμβο `targetId`
      const targetReply = this.network.sendRpc(
        this.nodeId,
        msg.targetId,
        {
          type: "PING",
          fromId: this.nodeId,
          fromAddress: this.address,
          piggyback: this.selectPiggybackRumors(),
        },
        currentTick,
      );

      if (!targetReply) return null;

      // Ενσωματώνουμε τυχόν φήμες/refutations του target και προωθούμε ACK στον αιτούντα!
      this.ingestPiggyback(targetReply.piggyback, currentTick);
      return {
        type: "ACK",
        fromId: this.nodeId,
        fromAddress: this.address,
        piggyback: this.selectPiggybackRumors(),
      };
    }

    return null;
  }

  /** Επιλέγει τον επόμενο στόχο με Randomized Round-Robin (O(N) worst-case detection!) */
  private pickNextProbeTarget(): string | null {
    while (true) {
      if (this.probeCursor >= this.probeOrder.length) {
        this.probeOrder = [];
        for (const [id, m] of this.members.entries()) {
          if (id !== this.nodeId && m.status !== "DEAD") {
            this.probeOrder.push(id);
          }
        }
        if (this.probeOrder.length === 0) return null;

        // Fisher-Yates ανακάτεμα
        for (let i = this.probeOrder.length - 1; i > 0; i--) {
          const j = this.nextRandU32() % (i + 1);
          const tmp = this.probeOrder[i];
          this.probeOrder[i] = this.probeOrder[j];
          this.probeOrder[j] = tmp;
        }
        this.probeCursor = 0;
      }

      const candidate = this.probeOrder[this.probeCursor++];
      const entry = this.members.get(candidate);
      if (entry && entry.status !== "DEAD") {
        return candidate;
      }
    }
  }

  private pickIndirectRelays(excludeTargetId: string): string[] {
    const pool: string[] = [];
    for (const [id, m] of this.members.entries()) {
      if (
        id !== this.nodeId &&
        id !== excludeTargetId &&
        m.status === "ALIVE"
      ) {
        pool.push(id);
      }
    }

    for (let i = pool.length - 1; i > 0; i--) {
      const j = this.nextRandU32() % (i + 1);
      const tmp = pool[i];
      pool[i] = pool[j];
      pool[j] = tmp;
    }

    return pool.slice(0, this.indirectPeersK);
  }

  private expireSuspects(currentTick: number): void {
    for (const [suspectId, sinceTick] of this.suspectSince.entries()) {
      if (currentTick - sinceTick >= this.suspectTimeoutTicks) {
        this.suspectSince.delete(suspectId);
        const entry = this.members.get(suspectId);
        if (entry && entry.status === "SUSPECT") {
          entry.status = "DEAD";
          entry.updatedAtTick = currentTick;
          this.enqueueRumor({
            nodeId: entry.nodeId,
            address: entry.address,
            status: "DEAD",
            incarnation: entry.incarnation,
          });
        }
      }
    }
  }

  /**
   * Εκτελεί έναν κύκλο πρωτοκόλλου SWIM (Expire Suspects -> PING -> Fallback PING_REQ -> Suspect).
   */
  stepTick(currentTick: number): void {
    this.expireSuspects(currentTick);

    const targetId = this.pickNextProbeTarget();
    if (!targetId) return;

    // 1. Απευθείας PING
    this.metrics.directPingsSent++;
    const directAck = this.network.sendRpc(
      this.nodeId,
      targetId,
      {
        type: "PING",
        fromId: this.nodeId,
        fromAddress: this.address,
        piggyback: this.selectPiggybackRumors(),
      },
      currentTick,
    );

    if (directAck) {
      this.ingestPiggyback(directAck.piggyback, currentTick);
      return;
    }

    // 2. Το απευθείας PING απέτυχε -> ζητάμε έμμεσο έλεγχο PING_REQ από k γείτονες!
    this.metrics.directPingFailures++;
    const relays = this.pickIndirectRelays(targetId);
    let rescuedByRelay = false;

    for (const relayId of relays) {
      this.metrics.indirectPingReqsSent++;
      const indirectAck = this.network.sendRpc(
        this.nodeId,
        relayId,
        {
          type: "PING_REQ",
          fromId: this.nodeId,
          fromAddress: this.address,
          targetId,
          piggyback: this.selectPiggybackRumors(),
        },
        currentTick,
      );

      if (indirectAck) {
        this.ingestPiggyback(indirectAck.piggyback, currentTick);
        rescuedByRelay = true;
        this.metrics.indirectSaves++;
        break;
      }
    }

    if (rescuedByRelay) return;

    // 3. Απέτυχαν τόσο το PING όσο και όλα τα PING_REQ -> μετάβαση σε SUSPECT!
    const targetEntry = this.members.get(targetId);
    if (targetEntry && targetEntry.status === "ALIVE") {
      this.applyRumor(
        {
          nodeId: targetEntry.nodeId,
          address: targetEntry.address,
          status: "SUSPECT",
          incarnation: targetEntry.incarnation,
        },
        currentTick,
      );
    }
  }

  getMember(nodeId: string): MemberEntry | undefined {
    const m = this.members.get(nodeId);
    return m ? { ...m } : undefined;
  }

  getAliveMembers(): MemberEntry[] {
    const out: MemberEntry[] = [];
    for (const m of this.members.values()) {
      if (m.status === "ALIVE") out.push({ ...m });
    }
    return out.sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1));
  }

  getAllMembers(): MemberEntry[] {
    return Array.from(this.members.values())
      .map((m) => ({ ...m }))
      .sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1));
  }
}
