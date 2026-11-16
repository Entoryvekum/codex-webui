// Synthetic protocol-shaped fixtures. Never copy private rollout contents here.
export const user = (id = 'native-user', clientId = 'client-one') => ({
  id, type: 'userMessage', clientId, content: [{ type: 'text', text: 'Explain the example.' }],
});
export const answer = (text = 'An example answer.') => ({ id: 'native-answer', type: 'agentMessage', phase: 'final_answer', text });
export const previous = { id: 'previous-turn', status: 'completed', items: [user('previous-user', 'previous-client')] };
export const running = { id: 'current-turn', status: 'inProgress', items: [user(), answer()] };
export const partial = { id: 'current-turn', status: 'inProgress', items: [] };
