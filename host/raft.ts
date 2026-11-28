export type Role = "Follower" | "Candidate" | "Leader";

export interface LogEntry {
  term: number;
  key: string;
  value: string;
}

// RPC Μηνύματα του Raft
interface RequestVoteArgs {
  term: number;
  candidateId: string;
  lastLogIndex: number;
  lastLogTerm: number;
}

interface RequestVoteReply {
  term: number;
  voteGranted: boolean;
}

interface AppendEntriesArgs {
  term: number;
  leaderId: string;
  prevLogIndex: number;
  prevLogTerm: number;
  entries: LogEntry[]; // Άδειο array = Heartbeat
  leaderCommit: number;
}

interface AppendEntriesReply {
  term: number;
  success: boolean;
}

/**
 * Εικονικό δίκτυο που συνδέει τους κόμβους του Raft cluster.
 * Επιτρέπει την προσομοίωση crash (disconnect) και επαναφοράς (reconnect).
 */
export class RaftNetwork {
  private nodes = new Map<string, RaftNode>();
  private disconnected = new Set<string>();

  register(node: RaftNode): void {
    this.nodes.set(node.id, node);
  }

  getPeerIds(selfId: string): string[] {
    return Array.from(this.nodes.keys()).filter((id) => id !== selfId);
  }

  getTotalNodes(): number {
    return this.nodes.size;
  }

  /** Προσομοιώνει crash / αποκοπή κόμβου από το δίκτυο */
  disconnect(nodeId: string): void {
    this.disconnected.add(nodeId);
    this.nodes.get(nodeId)?.stop();
  }

  /** Επαναφέρει έναν κόμβο στο δίκτυο */
  reconnect(nodeId: string): void {
    this.disconnected.delete(nodeId);
    this.nodes.get(nodeId)?.start();
  }

  sendRequestVote(
    fromId: string,
    toId: string,
    args: RequestVoteArgs,
  ): RequestVoteReply | null {
    if (this.disconnected.has(fromId) || this.disconnected.has(toId))
      return null;
    const target = this.nodes.get(toId);
    return target ? target.handleRequestVote(args) : null;
  }

  sendAppendEntries(
    fromId: string,
    toId: string,
    args: AppendEntriesArgs,
  ): AppendEntriesReply | null {
    if (this.disconnected.has(fromId) || this.disconnected.has(toId))
      return null;
    const target = this.nodes.get(toId);
    return target ? target.handleAppendEntries(args) : null;
  }
}

export class RaftNode {
  readonly id: string;
  private network: RaftNetwork;

  // Κατάσταση Raft (Persistent & Volatile)
  role: Role = "Follower";
  currentTerm = 0;
  votedFor: string | null = null;
  log: LogEntry[] = [];

  commitIndex = -1; // Δείκτης τελευταίας committed εγγραφής
  lastApplied = -1; // Δείκτης τελευταίας εγγραφής που εφαρμόστηκε στο State Machine

  // Τοπική βάση (State Machine) όπου εφαρμόζονται μόνο οι committed εγγραφές
  stateMachine = new Map<string, string>();

  // Κατάσταση μόνο για τον Leader: ποιο index περιμένει να στείλει σε κάθε Follower
  private nextIndex = new Map<string, number>();

  // Timers
  private electionTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(id: string, network: RaftNetwork) {
    this.id = id;
    this.network = network;
    this.network.register(this);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.role = "Follower";
    this.resetElectionTimer();
  }

  stop(): void {
    this.running = false;
    if (this.electionTimer) clearTimeout(this.electionTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.electionTimer = null;
    this.heartbeatTimer = null;
  }

  /**
   * Τυχαίο Election Timeout (150ms - 300ms).
   * Η τυχαιότητα αποτρέπει ταυτόχρονες υποψηφιότητες (split votes).
   */
  private resetElectionTimer(): void {
    if (this.electionTimer) clearTimeout(this.electionTimer);
    if (!this.running || this.role === "Leader") return;

    const timeoutMs = 150 + Math.floor(Math.random() * 150);
    this.electionTimer = setTimeout(() => this.startElection(), timeoutMs);
  }

  /**
   * Έναρξη Εκλογής: ο κόμβος γίνεται Candidate, αυξάνει το Term και ζητά ψήφους.
   */
  private startElection(): void {
    if (!this.running) return;

    this.role = "Candidate";
    this.currentTerm += 1;
    this.votedFor = this.id; // Ψηφίζει τον εαυτό του
    let votes = 1;

    const lastLogIndex = this.log.length - 1;
    const lastLogTerm = lastLogIndex >= 0 ? this.log[lastLogIndex].term : 0;
    const majority = Math.floor(this.network.getTotalNodes() / 2) + 1;

    for (const peerId of this.network.getPeerIds(this.id)) {
      const reply = this.network.sendRequestVote(this.id, peerId, {
        term: this.currentTerm,
        candidateId: this.id,
        lastLogIndex,
        lastLogTerm,
      });

      if (!reply) continue;

      // Αν κάποιος έχει νεότερο Term, υποχωρούμε αμέσως σε Follower
      if (reply.term > this.currentTerm) {
        this.stepDown(reply.term);
        return;
      }

      if (reply.voteGranted) {
        votes += 1;
      }
    }

    // Αν κερδίσαμε την πλειοψηφία, γινόμαστε Leader!
    if (this.role === "Candidate" && votes >= majority) {
      this.becomeLeader();
    } else {
      this.resetElectionTimer();
    }
  }

  private becomeLeader(): void {
    this.role = "Leader";
    if (this.electionTimer) clearTimeout(this.electionTimer);

    // Αρχικοποίηση nextIndex για κάθε Follower στο τέλος του log μας
    for (const peerId of this.network.getPeerIds(this.id)) {
      this.nextIndex.set(peerId, this.log.length);
    }

    // Άμεσο πρώτο heartbeat και επανάληψη κάθε 50ms
    this.broadcastAppendEntries();
    this.heartbeatTimer = setInterval(() => this.broadcastAppendEntries(), 50);
  }

  private stepDown(newTerm: number): void {
    this.currentTerm = newTerm;
    this.role = "Follower";
    this.votedFor = null;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.resetElectionTimer();
  }

  /**
   * Χειρισμός αιτήματος ψήφου (RequestVote RPC) από έναν Candidate.
   */
  handleRequestVote(args: RequestVoteArgs): RequestVoteReply {
    if (args.term < this.currentTerm) {
      return { term: this.currentTerm, voteGranted: false };
    }

    if (args.term > this.currentTerm) {
      this.stepDown(args.term);
    }

    // Έλεγχος ότι το log του Candidate είναι τουλάχιστον εξίσου ενημερωμένο με το δικό μας
    const myLastIndex = this.log.length - 1;
    const myLastTerm = myLastIndex >= 0 ? this.log[myLastIndex].term : 0;
    const logIsUpToDate =
      args.lastLogTerm > myLastTerm ||
      (args.lastLogTerm === myLastTerm && args.lastLogIndex >= myLastIndex);

    const canVote =
      this.votedFor === null || this.votedFor === args.candidateId;

    if (canVote && logIsUpToDate) {
      this.votedFor = args.candidateId;
      this.resetElectionTimer();
      return { term: this.currentTerm, voteGranted: true };
    }

    return { term: this.currentTerm, voteGranted: false };
  }

  /**
   * Χειρισμός Heartbeat / Log Replication (AppendEntries RPC) από τον Leader.
   */
  handleAppendEntries(args: AppendEntriesArgs): AppendEntriesReply {
    if (args.term < this.currentTerm) {
      return { term: this.currentTerm, success: false };
    }

    if (args.term > this.currentTerm || this.role !== "Follower") {
      this.stepDown(args.term);
    }

    // Λάβαμε έγκυρο heartbeat από τον Leader -> μηδενίζουμε το election timer
    this.resetElectionTimer();

    // Έλεγχος συνέπειας log (prevLogIndex / prevLogTerm)
    if (args.prevLogIndex >= 0) {
      if (
        args.prevLogIndex >= this.log.length ||
        this.log[args.prevLogIndex].term !== args.prevLogTerm
      ) {
        return { term: this.currentTerm, success: false };
      }
    }

    // Ενσωμάτωση νέων εγγραφών (αντικαθιστώντας τυχόν ασύμφωνες παλιές εγγραφές)
    if (args.entries.length > 0) {
      this.log = this.log.slice(0, args.prevLogIndex + 1).concat(args.entries);
    }

    // Ενημέρωση commitIndex και εφαρμογή στο τοπικό State Machine
    if (args.leaderCommit > this.commitIndex) {
      this.commitIndex = Math.min(args.leaderCommit, this.log.length - 1);
      this.applyCommittedEntries();
    }

    return { term: this.currentTerm, success: true };
  }

  /**
   * Υποβολή νέας εγγραφής στον Leader.
   * Επιστρέφει true αν η εγγραφή έγινε commit από την πλειοψηφία (Quorum).
   */
  propose(key: string, value: string): boolean {
    if (this.role !== "Leader") {
      throw new Error(
        `Ο κόμβος ${this.id} δεν είναι Leader (είναι ${this.role}).`,
      );
    }

    const entryIndex = this.log.length;
    this.log.push({ term: this.currentTerm, key, value });

    // Άμεση αποστολή στους Followers
    this.broadcastAppendEntries();

    return this.commitIndex >= entryIndex;
  }

  /**
   * Ο Leader στέλνει Heartbeats ή τις εγγραφές που λείπουν σε κάθε Follower.
   */
  private broadcastAppendEntries(): void {
    if (!this.running || this.role !== "Leader") return;

    const majority = Math.floor(this.network.getTotalNodes() / 2) + 1;
    let acks = 1; // Ο ίδιος ο Leader μετράει ως 1

    for (const peerId of this.network.getPeerIds(this.id)) {
      const nextIdx = this.nextIndex.get(peerId) ?? 0;
      const prevLogIndex = nextIdx - 1;
      const prevLogTerm = prevLogIndex >= 0 ? this.log[prevLogIndex].term : 0;
      const entries = this.log.slice(nextIdx);

      const reply = this.network.sendAppendEntries(this.id, peerId, {
        term: this.currentTerm,
        leaderId: this.id,
        prevLogIndex,
        prevLogTerm,
        entries,
        leaderCommit: this.commitIndex,
      });

      if (!reply) continue;

      if (reply.term > this.currentTerm) {
        this.stepDown(reply.term);
        return;
      }

      if (reply.success) {
        this.nextIndex.set(peerId, this.log.length);
        acks += 1;
      } else {
        // Αν το log του Follower υστερεί, πάμε ένα βήμα πίσω για να συγχρονιστεί
        this.nextIndex.set(peerId, Math.max(0, nextIdx - 1));
      }
    }

    // Αν η πλειοψηφία επιβεβαίωσε τις εγγραφές, τις κάνουμε commit!
    if (acks >= majority && this.log.length - 1 > this.commitIndex) {
      this.commitIndex = this.log.length - 1;
      this.applyCommittedEntries();
    }
  }

  /** Εφαρμόζει όλες τις committed εγγραφές στο τοπικό State Machine */
  private applyCommittedEntries(): void {
    while (this.lastApplied < this.commitIndex) {
      this.lastApplied += 1;
      const entry = this.log[this.lastApplied];
      this.stateMachine.set(entry.key, entry.value);
    }
  }
}
