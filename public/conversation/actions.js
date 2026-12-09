import {
  THREAD_NOT_FOUND,
  THREAD_ACTIVE_WRITER,
  THREAD_INPUT_LOCKED_MESSAGE,
  bridgeErrorCode,
  createBridgeError,
} from '../bridge-errors.js';
import { isExplicitRejection } from './controller.js';
import { recoveryStorageErrorMessage } from './submission-backup.js';

export function threadFromModelResult(result) {
  return {
    ...result.thread,
    ...(typeof result.model === 'string' ? { model: result.model } : {}),
    ...(Object.hasOwn(result, 'reasoningEffort')
      ? { reasoningEffort: result.reasoningEffort }
      : {}),
  };
}

// Owns native mutations and their retry/recovery rules. DOM and navigation are
// supplied as effects; no renderer can implicitly resume, revert or resend.
export function createConversationActions({
  state,
  store,
  controller,
  journal,
  rpc,
  models,
  inputLocked,
  ensureContext,
  queuePolicy,
  effects,
  switchError,
}) {
  let queueGeneration = 0,
    queueStart = null,
    lastOperation = null;
  const activeTurnId = () => store.state.activeTurnId || '';
  const ingest = (event) => {
    ensureContext();
    return store.dispatch(event);
  };
  function assertWritable(threadId) {
    if (state.active?.id !== threadId) throw switchError();
    if (inputLocked()) throw createBridgeError(THREAD_INPUT_LOCKED_MESSAGE, THREAD_ACTIVE_WRITER);
  }
  async function resume() {
    const threadId = state.active?.id;
    if (!threadId) return null;
    assertWritable(threadId);
    ensureContext();
    const version = models.beginRead();
    const { result } = await controller.request('thread/resume', { threadId, excludeTurns: true });
    if (state.active?.id !== threadId) throw switchError();
    const thread = threadFromModelResult(result);
    models.observe(thread, version);
    state.active = { ...state.active, ...thread, turns: state.active.turns };
    effects.threadChanged();
    return result;
  }
  async function revert(threadId, turnId, itemId, isCurrent, assertEditable, operation) {
    const hydrate = async () => {
      operation.phase = 'resuming';
      await resume();
      if (!isCurrent()) throw switchError();
    };
    const request = () => {
      assertEditable();
      operation.phase = 'reverting';
      return rpc('thread/revert', { threadId, beforeTurnId: turnId, beforeUserMessageId: itemId });
    };
    const needsResume = state.active?.canAcceptDirectInput !== true;
    assertEditable();
    if (needsResume) await hydrate();
    try {
      return await request();
    } catch (error) {
      // Retry only a definite missing runtime, once. A timeout is not a rejection.
      if (needsResume || bridgeErrorCode(error) !== THREAD_NOT_FOUND || !isCurrent()) throw error;
    }
    await hydrate();
    return request();
  }
  async function edit({
    threadId,
    turnId,
    itemId,
    text,
    clientUserMessageId,
    isCurrent,
    assertEditable,
    onReverted,
    startReplacement,
  }) {
    const context = store.context();
    const operation = { kind: 'edit', threadId, turnId, phase: 'saving', reverted: false };
    lastOperation = operation;
    try {
      assertWritable(threadId);
      const saved = await journal.persist(context, {
        clientUserMessageId,
        input: [{ type: 'text', text }],
        kind: 'start',
        status: 'awaiting-confirmation',
      });
      if (!saved) throw new Error(recoveryStorageErrorMessage(journal.lastError()));
      const result = await revert(threadId, turnId, itemId, isCurrent, assertEditable, operation);
      operation.reverted = true;
      if (!isCurrent()) {
        operation.phase = 'detached';
        return;
      }
      operation.phase = 'applying';
      onReverted(result);
      operation.phase = 'sending';
      const submission = await startReplacement(clientUserMessageId);
      operation.phase = submission?.status || 'submitted';
      return result;
    } catch (error) {
      operation.phase =
        operation.phase === 'saving' || isExplicitRejection(error)
          ? 'failed'
          : 'awaiting-confirmation';
      if (!operation.reverted && isExplicitRejection(error))
        journal.remove(context, clientUserMessageId);
      throw error;
    }
  }
  async function syncQueue(threadId = state.active?.id) {
    if (!threadId || threadId !== state.active?.id) return;
    ensureContext();
    const generation = ++queueGeneration;
    try {
      await controller.queue(threadId);
      if (generation === queueGeneration && !activeTurnId()) void startQueued();
    } catch {
      /* Reconciliation/polling will retry the read, never an unknown send. */
    }
  }
  async function startQueued() {
    const threadId = state.active?.id;
    if (!threadId || inputLocked() || activeTurnId() || queueStart) return;
    const record = store.nextQueued();
    if (!record) return;
    const context = store.context(),
      request = { threadId, clientUserMessageId: record.clientUserMessageId };
    queueStart = request;
    ingest({
      type: 'delivery',
      clientUserMessageId: record.clientUserMessageId,
      status: 'starting',
      context,
    });
    try {
      const params = () => ({
        threadId,
        queuedSubmissionId: record.queuedSubmissionId,
        ...queuePolicy(),
      });
      let result;
      try {
        result = await controller.request('thread/queue/start', params());
      } catch (error) {
        if (
          !/resume the thread before starting a queued message/i.test(error?.message || '') ||
          !store.isCurrent(context)
        )
          throw error;
        await resume();
        result = await controller.request('thread/queue/start', params());
      }
      if (!store.isCurrent(context)) return;
      const turn = result.result.turn;
      ingest({
        type: 'accepted',
        clientUserMessageId: record.clientUserMessageId,
        turnId: turn?.id,
        turn,
        context,
      });
      void syncQueue(threadId);
    } catch (error) {
      if (store.isCurrent(context)) {
        ingest({
          type: 'delivery',
          clientUserMessageId: record.clientUserMessageId,
          status: isExplicitRejection(error) ? 'queued' : 'awaiting-confirmation',
          context,
        });
        effects.error(error);
      }
      effects.sync();
    } finally {
      if (queueStart === request) queueStart = null;
    }
  }
  async function steer({ threadId, turnId, input, clientUserMessageId }) {
    const context = store.context(),
      params = { threadId, expectedTurnId: turnId, input, clientUserMessageId };
    const request = () =>
      controller.send({ method: 'turn/steer', params, clientUserMessageId, kind: 'steer' });
    try {
      return await request();
    } catch (error) {
      if (bridgeErrorCode(error) !== THREAD_NOT_FOUND || !store.isCurrent(context)) throw error;
    }
    await resume();
    return request();
  }
  async function send({
    threadId,
    turnId,
    input,
    clientUserMessageId,
    immediate = false,
    params = {},
  }) {
    assertWritable(threadId);
    if (!turnId)
      return controller.send({
        method: 'turn/start',
        params: { ...params, threadId, clientUserMessageId, input },
        clientUserMessageId,
        kind: 'start',
      });
    if (immediate) return steer({ threadId, turnId, input, clientUserMessageId });
    const result = await controller.send({
      method: 'thread/queue/add',
      params: { threadId, input, clientUserMessageId },
      clientUserMessageId,
      kind: 'queue',
    });
    if (!activeTurnId()) void startQueued();
    return result;
  }
  async function interrupt() {
    if (inputLocked()) return;
    const threadId = state.active?.id,
      turnId = activeTurnId();
    if (!threadId || !turnId) return;
    try {
      await rpc('turn/interrupt', { threadId, turnId });
      if (state.active?.id === threadId) ingest({ type: 'interruptedByUser', turnId });
    } catch (error) {
      if (state.active?.id === threadId) effects.error(error);
    } finally {
      if (state.active?.id === threadId) effects.sync();
    }
  }
  return {
    resume,
    edit,
    send,
    interrupt,
    syncQueue,
    startQueued,
    fork(threadId, lastTurnId) {
      if (state.active?.id !== threadId) throw switchError();
      if (activeTurnId()) throw new Error('Cannot fork a running conversation');
      return rpc('thread/fork', {
        threadId,
        lastTurnId,
        excludeTurns: true,
        deferGoalContinuation: true,
      });
    },
    resetQueue() {
      queueGeneration++;
      queueStart = null;
    },
    operation: () => lastOperation && { ...lastOperation },
  };
}
