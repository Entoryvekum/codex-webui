// Native revert excludes an entire turn. It cannot safely edit a later input
// within that turn, even when the turn has been interrupted or completed.
export const UNSAFE_MESSAGE_EDIT =
  'Only the opening message of a turn can be edited. Send a new message to correct a message sent during the turn.';

export function isTurnOpeningMessage(turn, itemId) {
  const first = turn?.items?.find((item) => item && !item.synthetic);
  return (
    typeof itemId === 'string' &&
    Boolean(itemId) &&
    !itemId.startsWith('local-') &&
    first?.type === 'userMessage' &&
    first.id === itemId
  );
}
