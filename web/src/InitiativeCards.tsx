import { useEffect, useState } from 'react';
import { scheduleLabel, type InitiativeCheckin, type InitiativeHistoryEntry, type Suggestion } from '../../shared/initiative';
import type { Preferences } from '../../shared/preferences';
import type { PanelTarget } from './panel-targets';
import type { Translate } from './shell-locale';
import { watchFeatures } from './activity';
import { Icon } from './Icon';
import { api, errorMessage } from './use-session';

const post = (url: string) => api<{ suggestion: Suggestion }>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

/**
 * Cards the app offers on its own: a connection that stopped working (a button to the page that fixes it), a routine the
 * bot proposes, or a timed routine that fits an event trigger. A routine card shows the full prompt and schedule, and
 * nothing is created or changed before [추가] / [바꾸기].
 */
export function InitiativeCards({ sessionId, onOpen, t }: { sessionId: string; onOpen: (target: PanelTarget) => void; t: Translate }) {
  const [cards, setCards] = useState<Suggestion[]>([]);
  const [error, setError] = useState('');
  const [working, setWorking] = useState<string | null>(null);
  useEffect(() => {
    let disposed = false;
    const reload = () => { void api<{ suggestions: Suggestion[] }>(`/api/initiative/suggestions?sessionId=${encodeURIComponent(sessionId)}`).then(data => { if (!disposed) setCards(data.suggestions); }).catch(() => undefined); };
    reload();
    const stop = watchFeatures(topic => { if (topic === 'initiative') reload(); }, reload);
    return () => { disposed = true; stop(); };
  }, [sessionId]);
  const act = async (card: Suggestion, action: 'accept' | 'dismiss') => {
    setError(''); setWorking(card.id);
    try { await post(`/api/initiative/suggestions/${encodeURIComponent(card.id)}/${action}`); setCards(current => current.filter(item => item.id !== card.id)); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setWorking(null); }
  };
  if (!cards.length) return null;
  const ko = t('ko', 'en') === 'ko';
  return <>
    {cards.map(card => <section key={card.id} className="initiative-card" aria-label={card.title}>
      <header><Icon name="plug" size={14} /><strong>{card.title}</strong></header>
      <p>{card.reason}</p>
      {card.draft && <dl>
        {card.kind === 'retrigger' && card.draft.current && <><dt>{t('지금 일정', 'Schedule now')}</dt><dd>{scheduleLabel(card.draft.current, ko)}</dd></>}
        <dt>{card.kind === 'retrigger' ? t('바꿀 일정', 'New schedule') : t('일정', 'Schedule')}</dt><dd>{scheduleLabel(card.draft.schedule, ko)}</dd>
        {card.draft.nextRunAt && card.draft.schedule.kind === 'cron' && <><dt>{t('다음 실행', 'Next run')}</dt><dd>{new Date(card.draft.nextRunAt).toLocaleString(t('ko-KR', 'en-US'), { timeZone: card.draft.schedule.timezone, weekday: 'short', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</dd></>}
        <dt>{t('자동화 이름', 'Routine name')}</dt><dd>{card.draft.name}</dd>
        <dt>{t('실행할 내용', 'What it does')}</dt><dd><pre>{card.draft.prompt}</pre></dd>
      </dl>}
      <div>
        {card.draft
          ? <button type="button" className="sand-button" data-variant="primary" disabled={working === card.id} onClick={() => void act(card, 'accept')}>{card.kind === 'retrigger' ? t('바꾸기', 'Change') : t('추가', 'Add')}</button>
          : card.target && <button type="button" className="sand-button" data-variant="primary" onClick={() => onOpen(card.target!)}>{card.action === 'open' ? t('메일함 열기', 'Open mailbox') : t('다시 연결', 'Reconnect')}</button>}
        <button type="button" className="sand-button" data-variant="ghost" disabled={working === card.id} onClick={() => void act(card, 'dismiss')}>{t('무시', 'Ignore')}</button>
      </div>
    </section>)}
    {error && <p role="alert" className="feature-error">{error}</p>}
  </>;
}

/** Settings › 알림: the check-in switch, the bot and times, [지금 확인], the last check-in and the history of cards. */
export function InitiativeSettings({ preferences, change, disabled, label }: { preferences: Preferences; change: (next: Preferences) => void; disabled: boolean; label: (en: string, korean: string) => string }) {
  const [bots, setBots] = useState<{ id: string; title: string; profile: { label: string } }[]>([]);
  const [checkins, setCheckins] = useState<InitiativeCheckin[]>([]);
  const [history, setHistory] = useState<InitiativeHistoryEntry[]>([]);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const { initiative } = preferences;
  useEffect(() => {
    let disposed = false;
    const reload = () => {
      void api<{ checkins: InitiativeCheckin[] }>('/api/initiative/checkins').then(data => { if (!disposed) setCheckins(data.checkins); }).catch(() => undefined);
      void api<{ history: InitiativeHistoryEntry[] }>('/api/initiative/history').then(data => { if (!disposed) setHistory(data.history.filter(entry => entry.kind !== 'reconnect')); }).catch(() => undefined);
    };
    void api<{ bots: { id: string; title: string; profile: { label: string } }[] }>('/api/product/bots').then(data => { if (!disposed) setBots(data.bots); }).catch(() => undefined);
    reload();
    const stop = watchFeatures(topic => { if (topic === 'initiative') reload(); }, reload);
    return () => { disposed = true; stop(); };
  }, []);
  const setInitiative = (patch: Partial<Preferences['initiative']>) => change({ ...preferences, initiative: { ...initiative, ...patch } });
  const checkNow = async () => {
    setError(''); setChecking(true);
    try { await api('/api/initiative/check-now', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setChecking(false); }
  };
  const last = checkins[0];
  const when = (at: string) => new Date(at).toLocaleString(preferences.locale);
  const status = { pending: label('Offered', '제안됨'), added: label('Added', '추가함'), dismissed: label('Ignored', '무시함'), resolved: label('Resolved by itself', '자동 해결') };
  const outcome = { done: label('Checked', '확인함'), failed: label('Failed', '실패'), skipped: label('Skipped', '건너뜀') };
  return <fieldset disabled={disabled}><legend>{label('Suggestions from the bot', '봇이 먼저 제안')}</legend>
    <label className="native-check"><input type="checkbox" checked={initiative.checkins} onChange={event => setInitiative({ checkins: event.target.checked })} />{label('Bot suggests first (checks up to twice a day)', '봇이 먼저 제안 (하루 최대 2번 확인)')}</label>
    <label>{label('Bot', '봇')}<select value={initiative.botId ?? ''} onChange={event => setInitiative({ botId: event.target.value || null })}>
      <option value="">{label('Choose a bot', '봇 고르기')}</option>
      {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.profile.label || bot.title}</option>)}
    </select></label>
    <label>{label('First check', '첫 번째 확인')}<input type="time" value={initiative.times[0]} onChange={event => event.target.value && setInitiative({ times: [event.target.value, initiative.times[1]] })} /></label>
    <label>{label('Second check', '두 번째 확인')}<input type="time" value={initiative.times[1]} onChange={event => event.target.value && setInitiative({ times: [initiative.times[0], event.target.value] })} /></label>
    <small>{label('Save first. A check reads this computer’s data for this bot only and sends it to the bot’s AI model: its last 40 typed requests (up to 200 characters each), its routines and its recent runs. Nothing is added or changed until you click Add or Change on a card.', '먼저 저장하세요. 확인할 때는 이 컴퓨터에 있는 이 봇의 데이터만 읽어 봇의 AI 모델에 보냅니다: 직접 입력한 최근 요청 최대 40개(각 200자까지), 자동화, 최근 실행 기록. 카드의 추가·바꾸기를 누르기 전에는 아무것도 추가하거나 바꾸지 않습니다.')}</small>
    <div className="native-actions"><button type="button" disabled={checking} onClick={() => void checkNow()}><Icon name="refresh" size={14} />{label('Check now', '지금 확인')}</button></div>
    {error && <p role="alert" className="native-error">{error}</p>}
    <p role="status">{label('Last check', '마지막 확인')}: {last ? `${when(last.at)} · ${outcome[last.outcome]} · ${last.reason}` : label('none yet', '아직 없음')}</p>
    <details><summary>{label('Suggestion history', '제안 기록')}</summary>
      {history.length ? <ul>{history.map(entry => <li key={entry.id}>{when(entry.at)} · {entry.actor === 'user' ? label('You', '사용자') : entry.actor === 'auto' ? label('App', '앱') : label('Bot', '봇')} · {entry.title} · {entry.from ? `${status[entry.from]} → ` : ''}{status[entry.to]} · {entry.reason}</li>)}</ul> : <p>{label('Nothing yet', '아직 없음')}</p>}
    </details>
  </fieldset>;
}
