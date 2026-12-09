import {
  applyMarketUpdate,
  createInstrumentAnalyticsState,
  readInstrumentMetrics,
  type InstrumentAnalyticsState,
  type MarketUpdateRecord,
} from './market-metrics';
import {
  isMarketProducerRequest,
  type InstrumentMetricsSnapshotRow,
  type MarketProducerRequest,
  type RunId,
  type RunStatus,
  type SimulationSettings,
  type WorkerScope,
} from './worker-contract';

type GenerationModule = Awaited<ReturnType<typeof loadGenerationModule>>;

/**
 * Loads the generation module through the shared loader. Kept as a
 * dynamically imported call so the worker entry stays the only importer of
 * the loader surface (and so tests can substitute the module seam).
 */
function loadGenerationModule() {
  return import('../wasm/wasm-loader').then((loader) =>
    loader.loadMarketGenerator()
  );
}

// The DOM lib types `self` as the window; inside the worker it is the
// dedicated worker scope, so the seam goes through the contract's port view.
const scope = self as unknown as WorkerScope;

/** The worker's own publication cadence, independent of batch generation. */
const PUBLICATION_INTERVAL_MS = 250;

/** Display symbols derived from instrument identities, one per identity. */
const INSTRUMENT_SYMBOLS = [
  'ALFA', 'BETA', 'GAMMA', 'DELTA', 'EPSILON', 'ZETA', 'ETA', 'THETA',
  'IOTA', 'KAPPA', 'LAMBDA', 'MU', 'NU', 'XI', 'OMICRON', 'PI', 'RHO',
  'SIGMA', 'TAU', 'UPSILON', 'PHI', 'CHI', 'PSI', 'OMEGA', 'ALPHA2',
  'BRAVO', 'CHARLIE', 'DELTA2', 'ECHO', 'FOXTROT', 'GOLF', 'HOTEL',
  'INDIA', 'JULIET', 'KILO', 'LIMA', 'MIKE', 'NOVEMBER', 'OSCAR',
  'PAPA', 'QUEBEC', 'ROMEO', 'SIERRA', 'TANGO', 'UNIFORM', 'VICTOR',
  'WHISKEY', 'XRAY', 'YANKEE', 'ZULU',
] as const;

function instrumentSymbol(instrumentId: number): string {
  const named = INSTRUMENT_SYMBOLS[instrumentId];
  return named ?? `INSTRUMENT-${instrumentId}`;
}

/** A decoded record is refused before it can touch cumulative totals. */
type RecordCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

function checkRecord(record: MarketUpdateRecord): RecordCheck {
  if (record.priceCents <= 0) {
    return { ok: false, reason: 'nonpositive trade price' };
  }
  if (record.tradeQuantity <= 0) {
    return { ok: false, reason: 'nonpositive trade quantity' };
  }
  if (record.bidCents <= 0) {
    return { ok: false, reason: 'nonpositive bid' };
  }
  if (record.bidCents >= record.askCents) {
    return { ok: false, reason: 'bid not below ask' };
  }
  if (record.bidQuantity < 0 || record.askQuantity < 0) {
    return { ok: false, reason: 'negative book quantity' };
  }
  return { ok: true };
}

/**
 * The run engine inside the worker: it owns the run identity, the settings
 * of the active run, the cumulative analytics state, the generation module,
 * and both timers (batch acquisition at the configured interval, snapshot
 * publication on its own slower cadence). One engine serves the whole
 * worker; a replacement run re-initializes the module and clears the
 * analytics before the first result of the new run can be posted. Every
 * command is acknowledged whatever its outcome: a run identity is allocated
 * the moment a command arrives, an establishment a newer command supersedes
 * during the module load is cut off once that load settles, and a failure
 * of the run itself ends it instead of repeating on every tick.
 */
class MarketProducerEngine {
  private runId: RunId = 0;
  private status: RunStatus = 'initializing';
  private settings: SimulationSettings | null = null;
  private states: InstrumentAnalyticsState[] = [];
  private generationModule: GenerationModule | null = null;
  private moduleLoad: Promise<GenerationModule> | null = null;
  private acquisitionTimer: ReturnType<typeof setInterval> | null = null;
  private publicationTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly out: WorkerScope) {}

  /** Handles one validated request; commands are processed in order. */
  handle(request: MarketProducerRequest): void {
    if (request.kind === 'ping') {
      this.out.postMessage({ kind: 'echo', id: request.id });
      return;
    }
    if (request.kind === 'pause') {
      this.pause(request.id);
      return;
    }
    if (request.kind === 'resume') {
      this.resume(request.id);
      return;
    }
    // start and apply share the replacement semantics: both establish a
    // clean run under the carried settings, running even from pause.
    void this.establishRun(request.kind, request.id, request.settings);
  }

  // -- run establishment --------------------------------------------------

  /**
   * Establishes the clean run a start or apply command asks for. The run
   * identity is allocated before the module load can yield, so overlapping
   * commands during the load each hold a distinct identity; once the load
   * settles, an establishment a newer command has superseded is cut off
   * before it can initialize the module or arm timers. Both outcomes
   * acknowledge the command, so its round trip always settles: the ack of a
   * failed or superseded command carries a null run identity.
   */
  private async establishRun(
    commandKind: 'start' | 'apply',
    requestId: number,
    settings: SimulationSettings
  ): Promise<void> {
    this.stopTimers();
    this.runId += 1;
    const runId = this.runId;
    const ackKind = commandKind === 'start' ? 'started' : 'applied';
    try {
      const generation = await this.ensureGenerationModule();
      if (runId !== this.runId) {
        this.acknowledge(ackKind, requestId, null);
        return;
      }
      generation.init(settings.instrumentCount, this.generationSeed(runId));
      this.settings = settings;
      this.states = Array.from(
        { length: settings.instrumentCount },
        () => createInstrumentAnalyticsState()
      );
      this.status = 'running';
      this.startTimers();
      this.acknowledge(ackKind, requestId, runId);
    } catch (error) {
      if (runId === this.runId) {
        this.status = 'error';
        this.postError(
          null,
          error instanceof Error
            ? error.message
            : `the market producer could not start: ${String(error)}`
        );
      }
      this.acknowledge(ackKind, requestId, null);
    }
  }

  /**
   * The one generation module every run shares. Concurrent callers await the
   * same load; a failed load is not retained, so the next command loads
   * again instead of inheriting the failure.
   */
  private ensureGenerationModule(): Promise<GenerationModule> {
    if (this.generationModule !== null) {
      return Promise.resolve(this.generationModule);
    }
    if (this.moduleLoad === null) {
      this.moduleLoad = this.loadSharedModule();
    }
    return this.moduleLoad;
  }

  private async loadSharedModule(): Promise<GenerationModule> {
    try {
      const module = await loadGenerationModule();
      this.generationModule = module;
      return module;
    } catch (error) {
      this.moduleLoad = null;
      throw error;
    }
  }

  private generationSeed(runId: RunId): number {
    // Deterministic per run, unique across runs, inside i32 range.
    return (runId * 2654435761) % 2147483647 + 1;
  }

  // -- lifecycle commands --------------------------------------------------

  private pause(requestId: number): void {
    if (this.status !== 'running') {
      this.out.postMessage({
        kind: 'paused',
        id: requestId,
        runId: this.runId > 0 ? this.runId : null,
        status: this.status,
      });
      return;
    }
    this.stopTimers();
    this.status = 'paused';
    // The closing snapshot reflects every event processed before the stop.
    this.publishSnapshot();
    this.out.postMessage({
      kind: 'paused',
      id: requestId,
      runId: this.runId,
      status: this.status,
    });
  }

  private resume(requestId: number): void {
    if (this.status !== 'paused') {
      this.out.postMessage({
        kind: 'resumed',
        id: requestId,
        runId: this.runId > 0 ? this.runId : null,
        status: this.status,
      });
      return;
    }
    this.status = 'running';
    this.startTimers();
    this.out.postMessage({
      kind: 'resumed',
      id: requestId,
      runId: this.runId,
      status: this.status,
    });
  }

  /**
   * Ends the active run on a failure it cannot recover from: both timers are
   * cleared so nothing repeats on later ticks, the condition becomes error,
   * one closing snapshot accounts for every record accepted before the
   * failure, and the typed error push follows it.
   */
  private failRun(message: string): void {
    this.stopTimers();
    this.status = 'error';
    this.publishSnapshot();
    this.postError(this.runId, message);
  }

  // -- timers and cadence --------------------------------------------------

  private startTimers(): void {
    if (this.acquisitionTimer === null && this.settings !== null) {
      this.acquisitionTimer = setInterval(
        () => this.generateOnce(),
        this.settings.batchIntervalMs
      );
    }
    if (this.publicationTimer === null) {
      this.publicationTimer = setInterval(
        () => this.publishSnapshot(),
        PUBLICATION_INTERVAL_MS
      );
    }
  }

  private stopTimers(): void {
    if (this.acquisitionTimer !== null) {
      clearInterval(this.acquisitionTimer);
      this.acquisitionTimer = null;
    }
    if (this.publicationTimer !== null) {
      clearInterval(this.publicationTimer);
      this.publicationTimer = null;
    }
  }

  // -- acquisition ---------------------------------------------------------

  /**
   * One acquisition tick: the batch is generated, decoded record by record,
   * and folded into the analytics. The generator's output is untrusted at
   * this boundary, so every record is checked before it can touch the
   * cumulative totals, and the first violation ends the run with a typed
   * error rather than corrupting state or repeating on every later tick.
   */
  private generateOnce(): void {
    if (this.generationModule === null || this.settings === null) {
      return;
    }
    const byteOffset = this.generationModule.generateBatch(
      this.settings.updatesPerBatch
    );
    const count = this.generationModule.recordCount();
    if (byteOffset < 0 || count <= 0) {
      this.failRun('the generation module refused the requested batch');
      return;
    }
    const words = new Uint32Array(
      this.generationModule.memory.buffer,
      byteOffset,
      count * 7
    );
    for (let record = 0; record < count; record += 1) {
      const base = record * 7;
      const update: MarketUpdateRecord = {
        instrumentId: words[base],
        priceCents: words[base + 1],
        tradeQuantity: words[base + 2],
        bidCents: words[base + 3],
        askCents: words[base + 4],
        bidQuantity: words[base + 5],
        askQuantity: words[base + 6],
      };
      if (update.instrumentId >= this.states.length) {
        this.failRun('generated update names an unknown instrument');
        return;
      }
      const check = checkRecord(update);
      if (!check.ok) {
        this.failRun(`generated update rejected: ${check.reason}`);
        return;
      }
      applyMarketUpdate(this.states[update.instrumentId], update);
    }
  }

  // -- publication ---------------------------------------------------------

  private publishSnapshot(): void {
    const rows: InstrumentMetricsSnapshotRow[] = this.states.map(
      (state, instrumentId) => ({
        instrumentId,
        symbol: instrumentSymbol(instrumentId),
        ...readInstrumentMetrics(state),
      })
    );
    this.out.postMessage({ kind: 'snapshot', runId: this.runId, rows });
  }

  /** Answers a command with the ack repeating its id and the engine's condition. */
  private acknowledge(
    kind: 'started' | 'applied',
    requestId: number,
    runId: RunId | null
  ): void {
    this.out.postMessage({
      kind,
      id: requestId,
      runId,
      status: this.status,
    });
  }

  /** Pushes the typed error for a failure of the named run, or of no run. */
  private postError(runId: RunId | null, message: string): void {
    this.out.postMessage({ kind: 'error', runId, message });
  }
}

const engine = new MarketProducerEngine(scope);

scope.onmessage = (event) => {
  const message = event.data;
  if (!isMarketProducerRequest(message)) {
    console.error(
      'market-producer worker received an unrecognized message',
      message
    );
    return;
  }
  engine.handle(message);
};
