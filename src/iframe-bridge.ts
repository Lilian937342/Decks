/**
 * Quadsort Deck SDK — Iframe Bridges (`iframe-bridge.ts`)
 *
 * Provides two typed bridges for deck HTML/JS webapps rendered inside Quadsort iframes:
 *
 * 1. `createCardBridge()` — For card templates under `models/<model>/` (`app.html`, `index.html`,
 *    `front.html`, and optional `back.html`).
 *    - Receives card `data`, `state`, `side`, and `flipped` events from the host
 *    - Triggers card flip, reports `endState` / summary, submits `review`, or triggers swipe `sort`
 *
 * 2. `createSettingsBridge()` — For deck dashboards under `settings/` (or `dashboard/`).
 *    - Receives deck metadata & persisted JSON `state` from the host
 *    - Reads, replaces (`setState` / `updateState`), or merges (`patchState`) the deck's `state` in SQLite
 *    - Queries the deck's local `.sqlite` database directly (`sql` proxy + Drizzle ORM adapter)
 *    - Requests a live queue reload (`refreshQueue`)
 */

export type CardSide = 'front' | 'back';
export type ReviewRating = 1 | 2 | 3 | 4;
export type SwipeDirection = 'up' | 'right' | 'down' | 'left';
export type SqlMethod = 'run' | 'all' | 'get' | 'values';

export interface CardStatePayload<
    TData extends Record<string, unknown> = Record<string, unknown>,
    TState extends Record<string, unknown> = Record<string, unknown>,
> {
    cardId: string;
    subjectId: string;
    subjectName: string;
    side: CardSide;
    hasBack: boolean;
    isFlipped: boolean;
    hasFlipped: boolean;
    data: TData;
    state: TState;
}

export interface CardFlipPayload {
    cardId: string;
    isFlipped: boolean;
    hasFlipped: boolean;
    flipCount: number;
    side: CardSide;
}

export interface CardBridgeOptions<
    TData extends Record<string, unknown> = Record<string, unknown>,
    TState extends Record<string, unknown> = Record<string, unknown>,
> {
    /** Called when the host delivers card context (`data`, `state`, `side`, etc.). */
    onState?: (payload: CardStatePayload<TData, TState>) => void;
    /** Called on both front and back iframes whenever a two-sided card flips. */
    onFlipped?: (payload: CardFlipPayload) => void;
    /** Default RPC timeout in ms (default: 10000). */
    timeoutMs?: number;
}

export interface DeckSettingsStatePayload<
    TState extends Record<string, unknown> = Record<string, unknown>,
> {
    bridgeId: string;
    subjectId: string;
    subjectName: string;
    description: string;
    version: string;
    root: string;
    isTestDeck: boolean;
    state: TState;
}

export interface SettingsBridgeOptions<
    TState extends Record<string, unknown> = Record<string, unknown>,
> {
    /** Called on initial load AND whenever state is updated. */
    onState?: (payload: DeckSettingsStatePayload<TState>) => void;
    /** Default RPC timeout in ms (default: 10000). */
    timeoutMs?: number;
}

interface PendingRpc {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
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

function createRequestId(prefix: string): string {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Bridge for card template iframes (`models/<model>/front.html`, `back.html`, `app.html`, `index.html`).
 */
export function createCardBridge<
    TData extends Record<string, unknown> = Record<string, unknown>,
    TState extends Record<string, unknown> = Record<string, unknown>,
>(options: CardBridgeOptions<TData, TState> = {}) {
    const defaultTimeout = options.timeoutMs ?? 10_000;
    const pending = new Map<string, PendingRpc>();
    const stateListeners = new Set<(payload: CardStatePayload<TData, TState>) => void>();
    const flipListeners = new Set<(payload: CardFlipPayload) => void>();

    if (options.onState) stateListeners.add(options.onState);
    if (options.onFlipped) flipListeners.add(options.onFlipped);

    let cardId = '';
    let latestContext: CardStatePayload<TData, TState> | null = null;
    let isReady = false;
    let resolveReady!: (payload: CardStatePayload<TData, TState>) => void;

    const ready = new Promise<CardStatePayload<TData, TState>>((resolve) => {
        resolveReady = resolve;
    });

    const handleMessage = (event: MessageEvent<unknown>): void => {
        const msg = event.data;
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
            const waiter = pending.get(requestId);
            if (!waiter) return;
            clearTimeout(waiter.timeout);
            pending.delete(requestId);

            if (msg.error !== undefined && msg.error !== null && msg.error !== false) {
                waiter.reject(new Error(toErrorMessage(msg.error)));
            } else {
                waiter.resolve(msg.payload);
            }
            return;
        }

        const payload = isPlainRecord(msg.payload) ? msg.payload : {};

        if (action === 'state') {
            const context = payload as unknown as CardStatePayload<TData, TState>;
            if (typeof context.cardId === 'string' && context.cardId) {
                cardId = context.cardId;
            }
            latestContext = context;
            if (!isReady && cardId) {
                isReady = true;
                resolveReady(context);
            }
            for (const listener of stateListeners) {
                listener(context);
            }
            return;
        }

        if (action === 'flipped') {
            const flipPayload = payload as unknown as CardFlipPayload;
            if (latestContext) {
                latestContext = {
                    ...latestContext,
                    isFlipped: flipPayload.isFlipped,
                    hasFlipped: flipPayload.hasFlipped,
                };
            }
            for (const listener of flipListeners) {
                listener(flipPayload);
            }
        }
    };

    window.addEventListener('message', handleMessage);

    const requestHost = async <T = unknown>(
        action: string,
        payload: Record<string, unknown> = {},
        timeoutMs = defaultTimeout,
    ): Promise<T> => {
        if (!cardId) {
            await ready;
        }

        const requestId = createRequestId('card');
        return new Promise<T>((resolve, reject) => {
            const timeout = setTimeout(() => {
                pending.delete(requestId);
                reject(new Error(`Card host request timed out: ${action}`));
            }, timeoutMs);

            pending.set(requestId, {
                resolve: resolve as (value: unknown) => void,
                reject,
                timeout,
            });

            window.parent.postMessage(
                {
                    card: cardId,
                    requestId,
                    action,
                    payload,
                },
                '*',
            );
        });
    };

    /** Fetches the latest card context (`cardId`, `side`, `hasBack`, `isFlipped`, `data`, `state`). */
    const getState = async (): Promise<CardStatePayload<TData, TState>> => {
        const context = await requestHost<CardStatePayload<TData, TState>>('getState');
        latestContext = context;
        return context;
    };

    /** Flips a two-sided card (`front.html` <-> `back.html`). Pass `true`/`false` to force a side. */
    const flip = async (
        forceFlipped?: boolean,
    ): Promise<{ ok: boolean; isFlipped: boolean; hasFlipped: boolean; flipCount: number }> => {
        const payload = typeof forceFlipped === 'boolean' ? { flipped: forceFlipped } : {};
        return requestHost('flip', payload);
    };

    /**
     * Attaches `endState` data to this card (sent back to `algorithm.js` inside `review.card.endState`)
     * and an optional short `summary` string displayed in the host's sorted bucket panel.
     */
    const updateEndState = async (
        endState: Record<string, unknown>,
        summary?: string,
    ): Promise<{ ok: boolean }> => {
        return requestHost('updateState', {
            endState,
            ...(summary ? { summary } : {}),
        });
    };

    /**
     * Triggers a card swipe in the host card pile (animating the card away and submitting the review).
     * Pass a numeric rating (`1 | 2 | 3 | 4`) or an explicit swipe direction (`'left' | 'down' | 'right' | 'up'`).
     */
    const sort = async (target: ReviewRating | SwipeDirection): Promise<{ ok: boolean }> => {
        const payload = typeof target === 'number' ? { rating: target } : { direction: target };
        return requestHost('sort', payload);
    };

    /**
     * Submits a review directly to `algorithm.js` without requiring a drag gesture.
     * Set `autoSwipe: true` to also animate the card out of the stack.
     */
    const review = async (params: {
        rating?: ReviewRating;
        direction?: SwipeDirection;
        endState?: Record<string, unknown>;
        autoSwipe?: boolean;
    }): Promise<{ ok: boolean; rating: ReviewRating; result: unknown }> => {
        return requestHost('review', params as Record<string, unknown>);
    };

    const onState = (listener: (payload: CardStatePayload<TData, TState>) => void): (() => void) => {
        stateListeners.add(listener);
        if (latestContext) listener(latestContext);
        return () => {
            stateListeners.delete(listener);
        };
    };

    const onFlipped = (listener: (payload: CardFlipPayload) => void): (() => void) => {
        flipListeners.add(listener);
        return () => {
            flipListeners.delete(listener);
        };
    };

    const dispose = (): void => {
        window.removeEventListener('message', handleMessage);
        for (const [id, waiter] of pending) {
            clearTimeout(waiter.timeout);
            waiter.reject(new Error('Card bridge disposed'));
            pending.delete(id);
        }
        stateListeners.clear();
        flipListeners.clear();
    };

    return {
        ready,
        requestHost,
        getState,
        flip,
        updateEndState,
        sort,
        review,
        onState,
        onFlipped,
        getCardId: () => cardId,
        getContext: () => latestContext,
        dispose,
    };
}

/**
 * Bridge for deck settings/dashboard webapps (`settings/index.html` or `dashboard/index.html`).
 */
export function createSettingsBridge<
    TState extends Record<string, unknown> = Record<string, unknown>,
>(options: SettingsBridgeOptions<TState> = {}) {
    const defaultTimeout = options.timeoutMs ?? 10_000;
    const pending = new Map<string, PendingRpc>();
    const stateListeners = new Set<(payload: DeckSettingsStatePayload<TState>) => void>();

    if (options.onState) stateListeners.add(options.onState);

    let latestContext: DeckSettingsStatePayload<TState> | null = null;
    let isReady = false;
    let resolveReady!: (payload: DeckSettingsStatePayload<TState>) => void;

    const ready = new Promise<DeckSettingsStatePayload<TState>>((resolve) => {
        resolveReady = resolve;
    });

    const handleMessage = (event: MessageEvent<unknown>): void => {
        const msg = event.data;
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
            const waiter = pending.get(requestId);
            if (!waiter) return;
            clearTimeout(waiter.timeout);
            pending.delete(requestId);

            if (msg.error !== undefined && msg.error !== null && msg.error !== false) {
                waiter.reject(new Error(toErrorMessage(msg.error)));
            } else {
                waiter.resolve(msg.payload);
            }
            return;
        }

        if (action === 'state' && isPlainRecord(msg.payload)) {
            const context = msg.payload as unknown as DeckSettingsStatePayload<TState>;
            latestContext = context;
            if (!isReady) {
                isReady = true;
                resolveReady(context);
            }
            for (const listener of stateListeners) {
                listener(context);
            }
        }
    };

    window.addEventListener('message', handleMessage);

    const requestHost = <T = unknown>(
        action: string,
        payload: Record<string, unknown> = {},
        timeoutMs = defaultTimeout,
    ): Promise<T> => {
        const requestId = createRequestId('settings');
        return new Promise<T>((resolve, reject) => {
            const timeout = setTimeout(() => {
                pending.delete(requestId);
                reject(new Error(`Settings host request timed out: ${action}`));
            }, timeoutMs);

            pending.set(requestId, {
                resolve: resolve as (value: unknown) => void,
                reject,
                timeout,
            });

            window.parent.postMessage(
                {
                    requestId,
                    action,
                    payload,
                },
                '*',
            );
        });
    };

    /** Fetches the latest persisted state object from the host database. */
    const getState = async (): Promise<TState> => {
        const res = await requestHost<{ state: TState }>('getState');
        return (res?.state ?? {}) as TState;
    };

    /** Replaces the entire persisted JSON `state` object in the host database and updates the live worker. */
    const setState = async (nextState: TState): Promise<TState> => {
        const res = await requestHost<{ ok: boolean; state: TState }>('updateState', {
            state: nextState,
        });
        return (res?.state ?? nextState) as TState;
    };

    /** Shallow-merges `patch` into the persisted JSON `state` object and updates the live worker. */
    const patchState = async (patch: Partial<TState>): Promise<TState> => {
        const res = await requestHost<{ ok: boolean; state: TState }>('patchState', {
            patch,
        });
        return (res?.state ?? ({ ...(latestContext?.state ?? {}), ...patch } as TState)) as TState;
    };

    /** Tells the host to rebuild the active card queue if this deck is currently active. */
    const refreshQueue = async (): Promise<{ ok: boolean }> => {
        return requestHost('refreshQueue');
    };

    const execSql = <T>(method: SqlMethod) => async (sql: string, params: unknown[] = []): Promise<T> => {
        return requestHost<T>('sql', { method, sql, params });
    };

    const sql = {
        run: execSql<unknown[]>('run'),
        all: execSql<unknown[][]>('all'),
        get: execSql<unknown[] | undefined>('get'),
        values: execSql<unknown[][]>('values'),
        drizzleCallback: async (
            query: string,
            params: unknown[],
            method: SqlMethod,
        ): Promise<{ rows: unknown[] }> => {
            const result = await requestHost<unknown[] | unknown[][] | undefined>('sql', {
                method,
                sql: query,
                params,
            });
            if (method === 'get') {
                return { rows: (result as unknown[]) ?? (undefined as unknown as unknown[]) };
            }
            return { rows: Array.isArray(result) ? result : [] };
        },
    };

    const onState = (listener: (payload: DeckSettingsStatePayload<TState>) => void): (() => void) => {
        stateListeners.add(listener);
        if (latestContext) listener(latestContext);
        return () => {
            stateListeners.delete(listener);
        };
    };

    const dispose = (): void => {
        window.removeEventListener('message', handleMessage);
        for (const [id, waiter] of pending) {
            clearTimeout(waiter.timeout);
            waiter.reject(new Error('Settings bridge disposed'));
            pending.delete(id);
        }
        stateListeners.clear();
    };

    return {
        ready,
        requestHost,
        getState,
        setState,
        updateState: setState,
        patchState,
        refreshQueue,
        sql,
        onState,
        getContext: () => latestContext,
        dispose,
    };
}
