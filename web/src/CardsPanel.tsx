import { useEffect, useState } from 'react';
import type { BillingAddress, CardInfo, CardUse } from '../../shared/credentials';
import { api, errorMessage } from './use-session';
import { SECURE_STORE } from './platform';
import './connectors.css';

type AddressSummary = Pick<BillingAddress, 'id' | 'label' | 'updatedAt'>;
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const emptyCard = { number: '', expMonth: '', expYear: '', cvc: '', holder: '', nickname: '', addressId: '', global: false, removeCvc: false };
const emptyAddress = { label: '', name: '', line1: '', line2: '', city: '', region: '', postalCode: '', country: 'KR', phone: '' };

function CardForm({ card, addresses, sessionId, busy, onSubmit, onCancel }: { card?: CardInfo; addresses: AddressSummary[]; sessionId?: string; busy: boolean; onSubmit(body: Record<string, unknown>): Promise<boolean>; onCancel?: () => void }) {
  const [form, setForm] = useState(() => card ? { ...emptyCard, expMonth: String(card.expMonth).padStart(2, '0'), expYear: String(card.expYear), holder: card.holder, nickname: card.nickname, addressId: card.addressId ?? '' } : emptyCard);
  const set = (key: keyof typeof emptyCard, value: string | boolean) => setForm(current => ({ ...current, [key]: value }));
  return <form onSubmit={event => {
    event.preventDefault();
    const body: Record<string, unknown> = { expMonth: Number(form.expMonth), expYear: Number(form.expYear), holder: form.holder, nickname: form.nickname, addressId: form.addressId || null };
    if (form.number) body.number = form.number;
    if (form.cvc) body.cvc = form.cvc;
    if (card && form.removeCvc) body.removeCvc = true;
    if (!card) body.sessionId = form.global || !sessionId ? null : sessionId;
    void onSubmit(body).then(saved => { if (saved) setForm(card ? { ...form, number: '', cvc: '', removeCvc: false } : emptyCard); });
  }}>
    <label>카드 번호{card && <small> (바꿀 때만 입력 · 현재 •••• {card.last4})</small>}<input required={!card} inputMode="numeric" autoComplete="off" value={form.number} maxLength={23} onChange={event => set('number', event.target.value)} placeholder="1234 5678 9012 3456" /></label>
    <div className="connector-actions">
      <label>유효기간 월<input required inputMode="numeric" autoComplete="off" value={form.expMonth} maxLength={2} onChange={event => set('expMonth', event.target.value)} placeholder="MM" /></label>
      <label>유효기간 연도<input required inputMode="numeric" autoComplete="off" value={form.expYear} maxLength={4} onChange={event => set('expYear', event.target.value)} placeholder="YYYY" /></label>
      <label>보안 코드 (선택){card?.hasCvc && <small> 저장됨</small>}<input type="password" inputMode="numeric" autoComplete="off" value={form.cvc} maxLength={4} onChange={event => set('cvc', event.target.value)} placeholder="CVC" /></label>
    </div>
    {card?.hasCvc && <label className="connector-check"><input type="checkbox" checked={form.removeCvc} onChange={event => set('removeCvc', event.target.checked)} />저장된 보안 코드 삭제</label>}
    <label>카드 소유자 이름<input required autoComplete="off" value={form.holder} maxLength={100} onChange={event => set('holder', event.target.value)} /></label>
    <label>별칭 (선택)<input autoComplete="off" value={form.nickname} maxLength={60} onChange={event => set('nickname', event.target.value)} placeholder="출장용 카드" /></label>
    <label>청구지 주소<select value={form.addressId} onChange={event => set('addressId', event.target.value)}><option value="">선택 안 함</option>{addresses.map(address => <option key={address.id} value={address.id}>{address.label}</option>)}</select></label>
    {!card && (sessionId ? <label className="connector-check"><input type="checkbox" checked={form.global} onChange={event => set('global', event.target.checked)} />모든 봇이 사용 요청 가능 (해제 시 현재 봇만)</label> : <p><small>선택된 봇이 없어 모든 봇이 사용 요청할 수 있는 카드로 저장됩니다.</small></p>)}
    <div className="connector-actions"><button disabled={busy}>{card ? '변경 저장' : `${SECURE_STORE}에 카드 저장`}</button>{onCancel && <button type="button" onClick={onCancel}>취소</button>}</div>
  </form>;
}

function AddressForm({ id, busy, onSubmit, onCancel }: { id?: string; busy: boolean; onSubmit(body: typeof emptyAddress): Promise<boolean>; onCancel(): void }) {
  const [form, setForm] = useState(emptyAddress);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!id) return;
    let disposed = false;
    void api<{ address: BillingAddress }>(`/api/cards/addresses/${id}`).then(({ address }) => { if (!disposed) setForm({ label: address.label, name: address.name, line1: address.line1, line2: address.line2, city: address.city, region: address.region, postalCode: address.postalCode, country: address.country, phone: address.phone }); }).catch(reason => { if (!disposed) setError(errorMessage(reason)); });
    return () => { disposed = true; };
  }, [id]);
  const field = (key: keyof typeof emptyAddress, label: string, required = false, max = 200) => <label>{label}<input required={required} autoComplete="off" value={form[key]} maxLength={max} onChange={event => setForm(current => ({ ...current, [key]: event.target.value }))} /></label>;
  return <form onSubmit={event => { event.preventDefault(); void onSubmit(form).then(saved => { if (saved) onCancel(); }); }}>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {field('label', '주소 이름', true, 60)}{field('name', '받는 사람', false, 100)}{field('line1', '주소', true)}{field('line2', '상세 주소')}
    <div className="connector-actions">{field('city', '도시', false, 100)}{field('region', '시/도', false, 100)}{field('postalCode', '우편번호', true, 20)}{field('country', '국가 코드', true, 2)}</div>
    {field('phone', '전화번호', false, 40)}
    <div className="connector-actions"><button disabled={busy}>{id ? '주소 변경 저장' : '주소 저장'}</button><button type="button" onClick={onCancel}>취소</button></div>
  </form>;
}

export function CardsPanel({ sessionId }: { sessionId?: string }) {
  const [cards, setCards] = useState<CardInfo[]>([]);
  const [addresses, setAddresses] = useState<AddressSummary[]>([]);
  const [uses, setUses] = useState<CardUse[]>([]);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [addressEditing, setAddressEditing] = useState<string | null>(null);
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  async function load() {
    const [vault, history] = await Promise.all([api<{ cards: CardInfo[]; addresses: AddressSummary[]; supported: boolean }>(`/api/cards${query}`), api<{ uses: CardUse[] }>(`/api/cards/uses${query}`)]);
    setCards(vault.cards); setAddresses(vault.addresses); setSupported(vault.supported); setUses(history.uses);
  }
  useEffect(() => {
    let disposed = false;
    const reload = () => { void Promise.all([api<{ cards: CardInfo[]; addresses: AddressSummary[]; supported: boolean }>(`/api/cards${query}`), api<{ uses: CardUse[] }>(`/api/cards/uses${query}`)]).then(([vault, history]) => { if (!disposed) { setCards(vault.cards); setAddresses(vault.addresses); setSupported(vault.supported); setUses(history.uses); } }).catch(reason => { if (!disposed) setError(errorMessage(reason)); }); };
    reload(); const timer = setInterval(reload, 6000);
    return () => { disposed = true; clearInterval(timer); };
  }, [query]);
  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true); setError('');
    try { await action(); await load(); return true; }
    catch (reason) { setError(errorMessage(reason)); return false; }
    finally { setBusy(false); }
  }
  const labels = new Map(cards.map(card => [card.id, card.label]));
  return <section aria-label="결제 카드">
    <p>카드 번호와 보안 코드는 {SECURE_STORE}에만 저장됩니다. 봇은 브랜드·끝 4자리·유효기간만 볼 수 있고, 사용할 때마다 카드와 결제 사이트(출처)를 명시한 승인을 받아야 하며, 승인 후에도 값은 봇의 브라우저 결제 양식에 직접 입력될 뿐 대화나 로그에 남지 않습니다.</p>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {!supported && <p role="alert">카드 저장에는 {SECURE_STORE} 사용이 필요합니다. 평문 대체 저장소는 사용하지 않습니다.</p>}
    <details className="connector-card"><summary>카드 추가</summary><CardForm addresses={addresses} sessionId={sessionId} busy={busy || !supported} onSubmit={body => act(() => api('/api/cards', json('POST', body)))} /></details>
    <h3>저장된 카드</h3>
    {!cards.length && <p>이 범위에 저장된 카드가 없습니다.</p>}
    {cards.map(card => <article className="connector-card" key={card.id}>
      <div className="connector-title"><h3>{card.label}</h3><span>{card.sessionId ? '현재 봇 전용' : '모든 봇'}</span></div>
      <p>{card.holder}{card.hasCvc ? ' · 보안 코드 저장됨' : ''}{card.addressId ? ` · 청구지: ${addresses.find(address => address.id === card.addressId)?.label ?? '알 수 없음'}` : ''}</p>
      <div className="connector-actions"><button disabled={busy} onClick={() => setEditing(editing === card.id ? null : card.id)}>편집</button><button disabled={busy} onClick={() => { if (window.confirm(`${card.label} 카드를 ${SECURE_STORE}에서 삭제할까요?`)) void act(() => api(`/api/cards/${card.id}`, { method: 'DELETE' })); }}>삭제</button></div>
      {editing === card.id && <CardForm key={card.updatedAt} card={card} addresses={addresses} busy={busy} onSubmit={body => act(() => api(`/api/cards/${card.id}`, json('PUT', body))).then(saved => { if (saved) setEditing(null); return saved; })} onCancel={() => setEditing(null)} />}
    </article>)}
    <div className="connector-actions"><h3>청구지 주소</h3><button disabled={busy || !supported} onClick={() => setAddressEditing(addressEditing === 'new' ? null : 'new')}>주소 추가</button></div>
    {addressEditing === 'new' && <div className="connector-card"><AddressForm busy={busy} onSubmit={body => act(() => api('/api/cards/addresses', json('POST', body)))} onCancel={() => setAddressEditing(null)} /></div>}
    {addresses.map(address => <article className="connector-card" key={address.id}>
      <div className="connector-title"><h3>{address.label}</h3><span>{SECURE_STORE}</span></div>
      <div className="connector-actions"><button disabled={busy} onClick={() => setAddressEditing(addressEditing === address.id ? null : address.id)}>편집</button><button disabled={busy} onClick={() => { if (window.confirm(`${address.label} 주소를 삭제할까요? 이 주소를 쓰는 카드는 청구지가 비워집니다.`)) void act(() => api(`/api/cards/addresses/${address.id}`, { method: 'DELETE' })); }}>삭제</button></div>
      {addressEditing === address.id && <AddressForm id={address.id} busy={busy} onSubmit={body => act(() => api(`/api/cards/addresses/${address.id}`, json('PUT', body)))} onCancel={() => setAddressEditing(null)} />}
    </article>)}
    {uses.length > 0 && <details className="connector-card"><summary>최근 카드 사용 기록</summary><ul>{uses.map(use => <li key={use.id}><small>{new Date(use.at).toLocaleString()} · {labels.get(use.cardId) ?? '삭제된 카드'} · {use.origin} · {use.error ? `실패: ${use.error}` : `입력됨: ${use.filled.join(', ') || '없음'}${use.missing.length ? ` · 못 찾음: ${use.missing.join(', ')}` : ''}`}</small></li>)}</ul></details>}
  </section>;
}
