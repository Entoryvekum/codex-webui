import { historyEvent, notificationEvent, snapshotEvent, TERMINAL } from './events.js';

export function createConversationController({
  store,
  rpc,
  clock = globalThis,
  onError = () => {},
  onPoll = () => {},
  onContextUsage = () => {},
  onInputStatus = () => {},
  canPoll = () => true,
  pollDelay = (delay) => delay,
  trace = () => {},
}) {
  let pollTimer = null,
    pollInFlight = null;
  let lastReconciliation = '';
  let liveCursor = null;
  let requestSerial = 0,
    inputStatusSerial = 0;
  const stale = () =>
    Object.assign(new Error('Conversation changed'), {
      staleConversation: true,
      silentTransportSwitch: true,
    });

  async function request(method, params, fence = store.readFence()) {
    const serial = ++requestSerial;
    const event = { type: 'request', method, threadId: params.threadId, ...fence };
    trace({ ...event, stage: 'started' });
    try {
      const result = await rpc(method, params);
      if (!store.isCurrent(fence.context)) {
        trace({ ...event, stage: 'ignored' }, 'stale-context');
        throw stale();
      }
      if (result?.contextUsage) {
        try {
          onContextUsage(result.contextUsage, fence);
        } catch {
          trace({ ...event, stage: 'ignored' }, 'context-usage');
        }
      }
      if (result?.inputStatus && serial > inputStatusSerial) {
        inputStatusSerial = serial;
        try {
          onInputStatus(result.inputStatus, fence);
        } catch {
          trace({ ...event, stage: 'ignored' }, 'ownership');
        }
      }
      trace({ ...event, stage: 'completed' });
      return { result, fence };
    } catch (error) {
      if (!error.staleConversation) trace({ ...event, stage: 'failed' }, 'request-failed');
      throw error;
    }
  }
  async function history(params) {
    const { result, fence } = await request('thread/turns/list', params);
    store.dispatch(historyEvent(result, { ...fence, page: true }));
    return result;
  }
  async function queue(threadId) {
    const fence = store.readFence(),
      submissions = [],
      cursors = new Set();
    let cursor = null;
    do {
      const { result } = await request(
        'thread/queue/list',
        { threadId, cursor, limit: 100 },
        fence,
      );
      submissions.push(...(result.data || []));
      cursor = result.nextCursor || null;
      if (cursor && cursors.has(cursor)) throw new Error('Queue cursor repeated');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    store.dispatch({ type: 'queue', submissions, ...fence });
    return submissions;
  }
  async function latest(threadId) {
    const fence = store.readFence(),
      params = { threadId, limit: 1, sortDirection: 'desc' };
    const { result } = await request(
      'thread/turns/list',
      { ...params, itemsView: 'notLoaded' },
      fence,
    );
    const turn = result.data?.[0];
    if (!turn) return null;
    if (turn.status === 'inProgress') {
      try {
        const cursor =
          liveCursor?.context.generation === fence.context.generation &&
          liveCursor?.context.threadId === threadId &&
          liveCursor?.turnId === turn.id
            ? liveCursor.value
            : null;
        const { result: live } = await request('host/thread/live', { threadId, cursor }, fence);
        if (live.active && live.turn?.id === turn.id) {
          const known = store.state.turns.get(turn.id),
            hasInput = (value) =>
              value?.items?.some((item) => item.type === 'userMessage' && item.content?.length);
          const knownInput = known?.order.some((key) => {
            const item = store.state.entities.get(key)?.data;
            return item?.type === 'userMessage' && item.content?.length;
          });
          if (!live.incremental || live.turn.items?.length)
            store.dispatch(
              snapshotEvent(live.turn, {
                ...fence,
                source: 'live',
                ...(live.itemOrdinals ? { sourceOrdinals: live.itemOrdinals } : {}),
              }),
            );
          liveCursor = live.cursor
            ? { context: fence.context, turnId: turn.id, value: live.cursor }
            : null;
          if (!hasInput(live.turn) && !knownInput) {
            try {
              const { result: full } = await request(
                'thread/turns/list',
                { ...params, itemsView: 'full' },
                fence,
              );
              // The full read supplies missing inputs. Its older output cannot
              // overwrite live facts already known at the start of this poll.
              store.dispatch(
                historyEvent(
                  {
                    data: (full.data || [])
                      .filter((item) => item.id === turn.id)
                      .map((item) => ({
                        ...item,
                        items: (item.items || []).filter((entry) => entry.type === 'userMessage'),
                      })),
                  },
                  fence,
                ),
              );
            } catch (error) {
              if (error.staleConversation) throw error;
            }
          }
          const reconciliation = JSON.stringify([
            fence.context.generation,
            turn.id,
            (live.turn.items || []).map((item) => item.id),
          ]);
          if (
            store.state.turns.get(turn.id)?.needsReconcile &&
            lastReconciliation !== reconciliation
          ) {
            trace({ type: 'reconcile', turnId: turn.id, ...fence }, 'ambiguous-identity');
            lastReconciliation = reconciliation;
            try {
              const fresh = store.readFence();
              const { result: full } = await request(
                'thread/turns/list',
                { ...params, itemsView: 'full' },
                fresh,
              );
              const canonical = full.data?.find((item) => item.id === turn.id);
              if (canonical)
                store.dispatch(
                  snapshotEvent(canonical, { ...fresh, source: 'poll', coverage: 'full' }),
                );
            } catch (error) {
              if (error.staleConversation) throw error;
            }
          }
          return store.turn(turn.id);
        }
      } catch (error) {
        if (error.staleConversation) throw error;
      }
    }
    try {
      const { result: full } = await request(
        'thread/turns/list',
        { ...params, itemsView: 'full' },
        fence,
      );
      const latest = full.data?.[0] || turn;
      store.dispatch(snapshotEvent(latest, { ...fence, coverage: 'full' }));
      return store.turn(latest.id);
    } catch (error) {
      if (error.staleConversation || !TERMINAL.has(turn.status)) throw error;
      store.dispatch(snapshotEvent(turn, { ...fence, coverage: 'notLoaded' }));
      return store.turn(turn.id);
    }
  }
  async function send({ method, params, clientUserMessageId, kind = 'start' }) {
    const context = store.context();
    if (!store.state.submissions.has(clientUserMessageId))
      store.dispatch({ type: 'submit', clientUserMessageId, input: params.input, kind, context });
    try {
      const { result } = await request(method, params, { context, since: store.state.revision });
      if (method === 'thread/queue/add') {
        store.dispatch({
          type: 'delivery',
          clientUserMessageId,
          status: 'queued',
          queuedSubmissionId: result.queuedSubmission?.id,
          context,
        });
      } else {
        const turnId = result.turn?.id || result.turnId || params.expectedTurnId;
        if (turnId)
          store.dispatch({
            type: 'accepted',
            clientUserMessageId,
            turnId,
            turn:
              result.turn && method === 'turn/start' && params.model && !result.turn.model
                ? { ...result.turn, model: params.model }
                : result.turn,
            context,
          });
        else
          store.dispatch({
            type: 'delivery',
            clientUserMessageId,
            status: 'awaiting-confirmation',
            context,
          });
      }
      return result;
    } catch (error) {
      if (store.isCurrent(context))
        store.dispatch({
          type: 'delivery',
          clientUserMessageId,
          status: isExplicitRejection(error) ? 'failed' : 'awaiting-confirmation',
          context,
        });
      throw error;
    }
  }
  function notify(method, params) {
    const event = notificationEvent(method, params);
    if (!event) return false;
    const applied = store.dispatch(event);
    if (applied && method === 'turn/started' && params.turn?.id)
      store.dispatch({ type: 'progress', turnId: params.turn.id, lifecycle: true });
    return applied;
  }
  function stopPolling() {
    if (pollTimer != null) clock.clearTimeout(pollTimer);
    pollTimer = null;
  }
  async function poll() {
    const context = store.context();
    if (!context.threadId) return;
    if (!canPoll() || pollInFlight?.generation === context.generation) {
      schedulePoll(2400);
      return;
    }
    const operation = { generation: context.generation };
    pollInFlight = operation;
    try {
      const turn = await latest(context.threadId);
      if (store.isCurrent(context)) onPoll(turn);
      return turn;
    } catch (error) {
      if (!error.staleConversation) onError(error);
    } finally {
      if (pollInFlight === operation) pollInFlight = null;
      if (store.isCurrent(context)) schedulePoll(store.state.activeTurnId ? 800 : 2400);
    }
  }
  function schedulePoll(delay = 800) {
    stopPolling();
    const context = store.context();
    pollTimer = clock.setTimeout(async () => {
      pollTimer = null;
      if (!store.isCurrent(context) || !context.threadId) return;
      await poll();
    }, pollDelay(delay));
  }
  return { store, request, history, queue, latest, send, notify, poll, schedulePoll, stopPolling };
}

export function isExplicitRejection(error) {
  // JSON-RPC/application errors are negative acknowledgments; an interrupted
  // transport, timeout or lost response is an unknown outcome.
  return Boolean(
    error &&
    !error.silentTransportSwitch &&
    !error.staleConversation &&
    !['TypeError', 'AbortError', 'TimeoutError'].includes(error.name) &&
    !/^Codex request timed out:/i.test(error.message || '') &&
    (error.code != null || error.data?.code || error.bridgeCode),
  );
}
