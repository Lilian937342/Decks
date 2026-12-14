export type WorkerRequest = {
    requestId: string;
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
};

export type WorkerMessage = {
    action?: string;
    event?: string;
    payload?: any;
    requestId?: string;
    bridge?: string;
    bridgeId?: string;
};

export function createWorkerBridge(options: {
    onState?: (payload: any, bridgeId: string) => void | Promise<void>;
    onUrgency?: (payload: any) => any | Promise<any>;
    onQueue?: (payload: any) => any | Promise<any>;
    onReview?: (payload: any) => any | Promise<any>;
} = {}) {
    const pending = new Map<string, WorkerRequest>();
    let bridgeId = '';

    const respond = (requestId: string | undefined, payload: any) => {
        if (!requestId) return;
        postMessage({ action: 'response', requestId, payload, bridge: bridgeId });
    };

    const requestHost = (event: string, payload: any = {}, timeoutMs = 10_000) => {
        const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

        return new Promise<any>((resolve, reject) => {
            const timeout = setTimeout(() => {
                pending.delete(requestId);
                reject(new Error(`Host request timed out: ${event}`));
            }, timeoutMs);

            pending.set(requestId, { requestId, resolve, reject, timeout });
            postMessage({ action: event, event, payload, requestId, bridge: bridgeId });
        });
    };

    const onmessage = async (message: MessageEvent<WorkerMessage>) => {
        const msg = message.data ?? {};

        if (msg.action === 'response' && msg.requestId) {
            const request = pending.get(msg.requestId);
            if (!request) return;
            clearTimeout(request.timeout);
            pending.delete(msg.requestId);
            if (msg.payload?.error) {
                request.reject(new Error(String(msg.payload.error)));
            } else {
                request.resolve(msg.payload);
            }
            return;
        }

        if (msg.action === 'state') {
            const payload = msg.payload ?? {};
            bridgeId = String(payload.bridgeId ?? msg.bridgeId ?? msg.bridge ?? bridgeId);
            await options.onState?.(payload, bridgeId);
            return;
        }

        const handlers: Record<string, ((payload: any) => any | Promise<any>) | undefined> = {
            urgency: options.onUrgency,
            queue: options.onQueue,
            review: options.onReview,
        };
        const handler = handlers[String(msg.action ?? '')];
        if (!handler) return;

        try {
            const payload = await handler(msg.payload ?? {});
            respond(msg.requestId, payload);
        } catch (error) {
            respond(msg.requestId, {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    };

    return { requestHost, onmessage, respond, getBridgeId: () => bridgeId };
}

export function createSqlProxy(requestHost: (event: string, payload?: any, timeoutMs?: number) => Promise<any>) {
    const execute = (method: 'run' | 'all' | 'get') => async (sql: string, params: any[] = []) => {
        return requestHost('sql', { method, sql, params });
    };

    return {
        run: execute('run'),
        all: execute('all'),
        get: execute('get'),
    };
}
