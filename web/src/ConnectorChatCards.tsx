import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { ConnectorChatCard } from '../../shared/connectors';
import { watchFeatures } from './activity';
import { api } from './use-session';

// The card form shares the connectors panel's building blocks; it loads only when a bot actually left a card.
const ConnectorChatCardView = lazy(() => import('./ConnectorsPanel').then(module => ({ default: module.ConnectorChatCardView })));

/** Connector cards for this conversation: a connector a bot added from chat that still needs the user's login or credential. */
export function ConnectorChatCards({ sessionId }: { sessionId: string }) {
  const [cards, setCards] = useState<ConnectorChatCard[]>([]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let disposed = false;
    const reload = () => { void api<{ cards: ConnectorChatCard[] }>(`/api/connectors/chat?sessionId=${encodeURIComponent(sessionId)}`).then(data => { if (!disposed) setCards(data.cards); }).catch(() => undefined); };
    reload();
    const stop = watchFeatures(topic => { if (topic === 'connectors') reload(); }, reload);
    return () => { disposed = true; stop(); };
  }, [sessionId, revision]);
  const changed = useCallback(() => setRevision(value => value + 1), []);
  if (!cards.length) return null;
  return <Suspense fallback={null}>{cards.map(card => <ConnectorChatCardView key={card.connectorId} card={card} sessionId={sessionId} onChange={changed} />)}</Suspense>;
}
