/**
 * Quadsort Deck SDK — Algorithm Web Worker Bridge (`algorithm-bridge.ts`)
 *
 * Drop-in helper for deck `algorithm.js` Web Workers.
 * Handles:
 *  - Initial & live `state` handshakes from the host app (including updates from `/settings`)
 *  - Typed RPC handlers for `urgency`, `queue` (with `limit`), and `review` (rating 1–4 + flip metadata)
 *  - Safe top-level `error` propagation matching the host's `requestHandler` protocol
 *  - Automatic waiting for `bridgeId` before sending worker -> host RPCs
 *  - SQLite proxy + 1-line Drizzle ORM (`drizzle-orm/sqlite-proxy`) adapter
 *  - Reading, replacing, and patching the deck's persisted JSON `state` in the host database
 */

export type ReviewRating = 1 | 2 | 3 | 4;
export type SqlMethod = 'run' | 'all' | 'get' | 'values';

export interface DeckCard<
    TData extends Record<string, unknown> = Record<string, unknown>,
    TState extends Record<string, unknown> = Record<string, unknown>,
    TEndState extends Record<string, unknown> = Record<string, unknown>,
> {
    /** Stable unique identifier used by the host to deduplicate preloaded cards. */
    id?: string;
    /** Optional short title shown in sorted history/buckets. */
    title?: string;
    /** Path to the card template folder relative to deck root (e.g. `models/flashcard`). */
    versoPath: string;
    /** Read-only card content sent to the card iframe(s). */
    data: TData;
    /** Per-card scheduling or rendering state sent to the card iframe(s). */
    state: TState;
    /** Optional state reported back by the card iframe before review. */
    endState?: TEndState;
}

export interface WorkerStatePayload<
    TState extends Record<string, unknown> = Record<string, unknown>,
> {
    bridgeId: string;
    subjectId: string;
    state: TState;
}

export interface QueueRequestPayload {
    /** Maximum number of cards the host wants preloaded (user setting, default 3). */
    limit?: number;
}

export interface ReviewRequestPayload<
    TData extends Record<string, unknown> = Record<string, unknown>,
    TState extends Record<string, unknown> = Record<string, unknown>,
    TEndState extends Record<string, unknown> = Record<string, unknown>,
> {
    card: DeckCard<TData, TState, TEndState>;
    /** Numeric review rating: 1 = Again, 2 = Hard, 3 = Good, 4 = Easy. */
    rating: ReviewRating;
    /** True if the user flipped a two-sided card at least once before rating. */
    flipped: boolean;
    /** True if the card was showing its back side at the moment it was rated. */
    isFlipped: boolean;
    /** Total number of times the card was flipped during this review. */
    flipCount: number;
    /** True if the rendered model has a `back.html` side. */
    hasBack: boolean;
}

export type UrgencyResult = number | { urgency: number };
export type QueueResult = DeckCard[] | { queue: DeckCard[] };

export interface WorkerMessage {
    action?: string;
    event?: string;
    payload?: unknown;
    requestId?: string;
    error?: unknown;
    bridge?: string;
    bridgeId?: string;
}

interface PendingHostRequest {
    requestId: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
}

export interface WorkerBridgeOptions<
    TState extends Record<string, unknown> = Record<string, unknown>,
> {
    /** Called on initial worker boot AND whenever `/settings` updates the deck's persisted state. */
    onState?: (payload: WorkerStatePayload<TState>, bridgeId: string) => void | Promise<void>;
    /** Return urgency multiplier: `< 0` ineligible, `0..1` lower priority, `> 1` boost priority. */
    onUrgency?: (payload: Record<string, unknown>) => UrgencyResult | Promise<UrgencyResult>;
    /** Return up to `payload.limit` next cards to preload & display. */
    onQueue?: (payload: QueueRequestPayload) => QueueResult | Promise<QueueResult>;
    /** Persist a card review (`rating` 1..4 + flip metadata + optional `card.endState`). */
    onReview?: (payload: ReviewRequestPayload) => unknown | Promise<unknown>;
    /** Automatically attach `self.onmessage` (default: `false` so you can bind manually if preferred). */
    autoAttach?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

export function createWorkerBridge<
    TState extends Record<string, unknown> = Record<string, unknown>,
>(options: WorkerBridgeOptions<TState> = {}) {
    const pending = new Map<string, PendingHostRequest>();

    let bridgeId = '';
    let subjectId = '';
    let currentState = {} as TState;
    let isReady = false;
    let resolveReady!: (payload: WorkerStatePayload<TState>) => void;

    const ready = new Promise<WorkerStatePayload<TState>>((resolve) => {
        resolveReady = resolve;
    });

    const post = (message: Record<string, unknown>) => {
        (self as unknown as { postMessage: (msg: unknown) => void }).postMessage(message);
    };

    const respond = (requestId: string | undefined, payload: unknown): void => {
        if (!requestId) return;
        post({
            action: 'response',
            event: 'response',
            requestId,
            payload,
            bridge: bridgeId,
        });
    };

    const respondError = (requestId: string | undefined, error: unknown): void => {
        if (!requestId) return;
        post({
            action: 'response',
            event: 'response',
            requestId,
            error: toErrorMessage(error),
            bridge: bridgeId,
        });
    };

    const requestHost = async <T = unknown>(
        action: string,
        payload: Record<string, unknown> = {},
        timeoutMs = 10_000,
    ): Promise<T> => {
        if (!bridgeId) {
            await ready;
        }

        const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        return new Promise<T>((resolve, reject) => {
            const timeout = setTimeout(() => {
                pending.delete(requestId);
                reject(new Error(`Host request timed out: ${action}`));
            }, timeoutMs);

            pending.set(requestId, {
                requestId,
                resolve: resolve as (value: unknown) => void,
                reject,
                timeout,
            });

            post({
                action,
                event: action,
                payload,
                requestId,
                bridge: bridgeId,
            });
        });
    };

    const updateState = async (nextState: TState): Promise<TState> => {
        const response = await requestHost<{ ok: boolean; state?: TState }>('updateState', {
            state: nextState,
        });
        currentState = (response?.state ?? { ...nextState }) as TState;
        return { ...currentState };
    };

    const patchState = async (patch: Partial<TState>): Promise<TState> => {
        const response = await requestHost<{ ok: boolean; state?: TState }>('patchState', {
            patch,
        });
        currentState = (response?.state ?? { ...currentState, ...patch }) as TState;
        return { ...currentState };
    };

    const onmessage = async (message: MessageEvent<WorkerMessage>): Promise<void> => {
        const msg = message.data;
        if (!isPlainRecord(msg)) return;

        const action =
            typeof msg.action === 'string'
                ? msg.action
                : typeof msg.event === 'string'
                    ? msg.event
                    : '';
        if (!action) return;

        const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;

        if (action === 'response' && requestId) {
            const request = pending.get(requestId);
            if (!request) return;
            clearTimeout(request.timeout);
            pending.delete(requestId);

            // Host puts errors on top-level `msg.error`; also tolerate legacy `msg.payload.error`
            if (msg.error !== undefined && msg.error !== null && msg.error !== false) {
                request.reject(new Error(toErrorMessage(msg.error)));
            } else if (isPlainRecord(msg.payload) && msg.payload.error) {
                request.reject(new Error(toErrorMessage(msg.payload.error)));
            } else {
                request.resolve(msg.payload);
            }
            return;
        }

        const payload = isPlainRecord(msg.payload) ? msg.payload : {};

        if (action === 'state') {
            const nextBridgeId = String(payload.bridgeId ?? msg.bridgeId ?? msg.bridge ?? bridgeId);
            const nextSubjectId = String(payload.subjectId ?? subjectId);
            const nextState = (isPlainRecord(payload.state) ? { ...payload.state } : {}) as TState;

            bridgeId = nextBridgeId;
            subjectId = nextSubjectId;
            currentState = nextState;

            const statePayload: WorkerStatePayload<TState> = {
                bridgeId,
                subjectId,
                state: { ...currentState },
            };

            if (!isReady && bridgeId) {
                isReady = true;
                resolveReady(statePayload);
            }

            await options.onState?.(statePayload, bridgeId);
            return;
        }

        try {
            if (action === 'urgency') {
                if (!options.onUrgency) {
                    respond(requestId, { urgency: 1 });
                    return;
                }
                const raw = await options.onUrgency(payload);
                const normalized =
                    typeof raw === 'number' ? { urgency: raw } : raw;
                respond(requestId, normalized);
                return;
            }

            if (action === 'queue') {
                if (!options.onQueue) {
                    respond(requestId, { queue: [] });
                    return;
                }
                const rawLimit = Number(payload.limit);
                const queuePayload: QueueRequestPayload =
                    Number.isFinite(rawLimit) && rawLimit > 0
                        ? { limit: Math.floor(rawLimit) }
                        : {};
                const raw = await options.onQueue(queuePayload);
                const normalized = Array.isArray(raw) ? { queue: raw } : raw;
                respond(requestId, normalized);
                return;
            }

            if (action === 'review') {
                if (!options.onReview) {
                    respond(requestId, { ok: true });
                    return;
                }
                const result = await options.onReview(payload as unknown as ReviewRequestPayload);
                respond(requestId, result ?? { ok: true });
                return;
            }

            respondError(requestId, `Unsupported worker action "${action}"`);
        } catch (error) {
            respondError(requestId, error);
        }
    };

    if (options.autoAttach && typeof self !== 'undefined') {
        (self as unknown as { onmessage: typeof onmessage }).onmessage = onmessage;
    }

    return {
        ready,
        requestHost,
        onmessage,
        respond,
        respondError,
        updateState,
        patchState,
        getBridgeId: () => bridgeId,
        getSubjectId: () => subjectId,
        getState: () => ({ ...currentState }),
    };
}

export type HostRequester = <T = unknown>(
    action: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
) => Promise<T>;

export interface SqlProxy {
    run: (sql: string, params?: unknown[]) => Promise<unknown[]>;
    all: (sql: string, params?: unknown[]) => Promise<unknown[][]>;
    get: (sql: string, params?: unknown[]) => Promise<unknown[] | undefined>;
    values: (sql: string, params?: unknown[]) => Promise<unknown[][]>;
    /**
     * Direct callback for `drizzle-orm/sqlite-proxy`:
     * ```ts
     * import { drizzle } from 'drizzle-orm/sqlite-proxy';
     * const db = drizzle(sqlProxy.drizzleCallback, { schema });
     * ```
     */
    drizzleCallback: (
        sql: string,
        params: unknown[],
        method: SqlMethod,
    ) => Promise<{ rows: unknown[] }>;
}

export function createSqlProxy(requestHost: HostRequester): SqlProxy {
    const exec = <T>(method: SqlMethod) => async (sql: string, params: unknown[] = []): Promise<T> => {
        return requestHost<T>('sql', { method, sql, params });
    };

    const run = exec<unknown[]>('run');
    const all = exec<unknown[][]>('all');
    const get = exec<unknown[] | undefined>('get');
    const values = exec<unknown[][]>('values');

    const drizzleCallback = async (
        sql: string,
        params: unknown[],
        method: SqlMethod,
    ): Promise<{ rows: unknown[] }> => {
        const result = await requestHost<unknown[] | unknown[][] | undefined>('sql', {
            method,
            sql,
            params,
        });

        if (method === 'get') {
            // drizzle-orm/sqlite-proxy expects `{ rows: rowArray }` or `{ rows: undefined as any }` for `.get()`
            return { rows: (result as unknown[]) ?? (undefined as unknown as unknown[]) };
        }

        return { rows: Array.isArray(result) ? result : [] };
    };

    return {
        run,
        all,
        get,
        values,
        drizzleCallback,
    };
}
