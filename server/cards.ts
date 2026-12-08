import { randomUUID } from 'node:crypto';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService, type LocalTool } from './feature-context.js';
import { platformSecrets, secureStorageSupported, type SecretStorage } from './secrets.js';
import { fillSecureFields, type SecureFillKind } from './computer.js';
import type { BillingAddress, CardBrand, CardInfo, CardUse } from '../shared/credentials.js';

interface StoredCard { number: string; cvc?: string }
type AddressFields = Omit<BillingAddress, 'id' | 'updatedAt'>;
interface CardRow { id: string; session_id: string | null; nickname: string; holder: string; brand: CardBrand; last4: string; exp_month: number; exp_year: number; has_cvc: number; address_id: string | null; updated_at: string }

export function luhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) { digit *= 2; if (digit > 9) digit -= 9; }
    sum += digit;
  }
  return sum % 10 === 0;
}
export function cardBrand(digits: string): CardBrand {
  if (/^4/.test(digits)) return 'visa';
  if (/^(?:5[1-5]|2(?:2[2-9][1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720))/.test(digits)) return 'mastercard';
  if (/^3[47]/.test(digits)) return 'amex';
  if (/^(?:6011|65|64[4-9])/.test(digits)) return 'discover';
  if (/^35(?:2[89]|[3-8]\d)/.test(digits)) return 'jcb';
  if (/^3(?:0[0-5]|[689])/.test(digits)) return 'diners';
  if (/^62/.test(digits)) return 'unionpay';
  return 'unknown';
}
const BRAND_LABEL: Record<CardBrand, string> = { visa: 'Visa', mastercard: 'Mastercard', amex: 'American Express', discover: 'Discover', jcb: 'JCB', diners: 'Diners Club', unionpay: 'UnionPay', unknown: 'Card' };
/** The approver-visible label; tool calls must repeat it exactly so the approval names the real card. */
export function cardLabel(card: { nickname: string; brand: CardBrand; last4: string; expMonth: number; expYear: number }): string {
  return `${card.nickname || BRAND_LABEL[card.brand]} · ${BRAND_LABEL[card.brand]} •••• ${card.last4} · ${String(card.expMonth).padStart(2, '0')}/${String(card.expYear % 100).padStart(2, '0')}`;
}
const publicCard = (row: CardRow): CardInfo => {
  const card = { id: row.id, sessionId: row.session_id, nickname: row.nickname, holder: row.holder, brand: row.brand, last4: row.last4, expMonth: row.exp_month, expYear: row.exp_year, hasCvc: !!row.has_cvc, addressId: row.address_id, updatedAt: row.updated_at };
  return { ...card, label: cardLabel(card) };
};
const shortText = (value: unknown, name: string, max: number, required = false): string => {
  if (value === undefined || value === null) { if (required) throw new FeatureError(400, `${name}을(를) 입력하세요.`); return ''; }
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new FeatureError(400, `${name}은(는) ${max}자 이내의 문자열이어야 합니다.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new FeatureError(400, `${name}을(를) 입력하세요.`);
  return trimmed;
};
function cardNumber(value: unknown): string {
  const digits = typeof value === 'string' ? value.replace(/[\s-]/g, '') : '';
  if (!/^\d{12,19}$/.test(digits) || !luhn(digits)) throw new FeatureError(400, '올바른 카드 번호가 아닙니다.');
  return digits;
}
function expiry(month: unknown, year: unknown): { expMonth: number; expYear: number } {
  const m = Number(month), raw = Number(year);
  const y = raw < 100 ? 2000 + raw : raw;
  const now = new Date();
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y > now.getFullYear() + 25) throw new FeatureError(400, '유효기간이 올바르지 않습니다.');
  if (y < now.getFullYear() || y === now.getFullYear() && m < now.getMonth() + 1) throw new FeatureError(400, '이미 만료된 카드입니다.');
  return { expMonth: m, expYear: y };
}
function cvcValue(value: unknown, brand: CardBrand): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !(brand === 'amex' ? /^\d{4}$/ : /^\d{3,4}$/).test(value)) throw new FeatureError(400, '보안 코드(CVC)는 3–4자리 숫자여야 합니다.');
  return value;
}
function addressFields(body: Record<string, unknown>): AddressFields {
  const address = {
    label: shortText(body.label, '주소 이름', 60, true), name: shortText(body.name, '받는 사람', 100), line1: shortText(body.line1, '주소', 200, true), line2: shortText(body.line2, '상세 주소', 200),
    city: shortText(body.city, '도시', 100), region: shortText(body.region, '시/도', 100), postalCode: shortText(body.postalCode, '우편번호', 20, true), country: shortText(body.country, '국가', 2, true).toUpperCase(), phone: shortText(body.phone, '전화번호', 40),
  };
  if (!/^[A-Z]{2}$/.test(address.country)) throw new FeatureError(400, '국가는 KR, US 같은 2자리 코드로 입력하세요.');
  return address;
}
const expired = (row: { exp_month: number; exp_year: number }) => { const now = new Date(); return row.exp_year < now.getFullYear() || row.exp_year === now.getFullYear() && row.exp_month < now.getMonth() + 1; };

export interface CardOptions { vault?: SecretStorage; fill?: typeof fillSecureFields }

export function installCards(context: FeatureContext, options: CardOptions = {}): FeatureService {
  const { app, store } = context;
  const db = store.db;
  const vault = options.vault ?? platformSecrets(store);
  const fill = options.fill ?? fillSecureFields;
  const retiring = new Set<string>();
  let pending: Promise<unknown> = Promise.resolve();
  let closing = false;
  db.exec(`CREATE TABLE IF NOT EXISTS feature_cards (id TEXT PRIMARY KEY, session_id TEXT, nickname TEXT NOT NULL, holder TEXT NOT NULL, brand TEXT NOT NULL, last4 TEXT NOT NULL, exp_month INTEGER NOT NULL, exp_year INTEGER NOT NULL, has_cvc INTEGER NOT NULL, address_id TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS feature_card_addresses (id TEXT PRIMARY KEY, label TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS feature_card_uses (id TEXT PRIMARY KEY, card_id TEXT NOT NULL, session_id TEXT NOT NULL, origin TEXT NOT NULL, filled TEXT NOT NULL, missing TEXT NOT NULL, error TEXT, at TEXT NOT NULL);`);
  const mutate = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closing) return Promise.reject(new FeatureError(503, '카드 저장소가 종료 중입니다.'));
    const result = pending.then(operation); pending = result.catch(() => {}); return result;
  };
  const requireOwner = (sessionId: string | null) => {
    if (sessionId === null) return;
    if (retiring.has(sessionId)) throw new FeatureError(409, '이 봇은 삭제 중입니다.');
    requireSession(context, sessionId);
  };
  const owner = (value: unknown): string | null => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') throw new FeatureError(400, '올바르지 않은 봇 ID입니다.');
    requireOwner(value); return value;
  };
  const getRow = (id: string) => db.prepare('SELECT * FROM feature_cards WHERE id = ?').get(id) as unknown as CardRow | undefined;
  const requireAddress = (id: unknown): string | null => {
    if (id === undefined || id === null || id === '') return null;
    if (typeof id !== 'string' || !db.prepare('SELECT id FROM feature_card_addresses WHERE id = ?').get(id)) throw new FeatureError(404, '청구지 주소를 찾을 수 없습니다.');
    return id;
  };
  /** A failed secure-storage write must not leave orphaned card data. */
  const saveSecret = async (key: string, value: unknown, commit: () => void, rollback: boolean) => {
    try { await vault.set(key, value); commit(); }
    catch (error) { if (rollback) await vault.delete(key).catch(() => undefined); throw error; }
  };

  app.use('/api/cards', route((req, _res, next) => {
    if (['POST', 'PUT'].includes(req.method) && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) throw new FeatureError(400, 'JSON 객체가 필요합니다.');
    next();
  }));
  app.get('/api/cards', route((req, res) => {
    const sessionId = owner(req.query.sessionId);
    const cards = (db.prepare('SELECT * FROM feature_cards WHERE session_id IS NULL OR session_id = ? ORDER BY nickname, last4').all(sessionId) as unknown as CardRow[]).map(publicCard);
    const addresses = db.prepare('SELECT id, label, updated_at AS updatedAt FROM feature_card_addresses ORDER BY label').all();
    res.set('Cache-Control', 'no-store').json({ cards, addresses, supported: secureStorageSupported() });
  }));
  app.post('/api/cards', route(async (req, res) => {
    const number = cardNumber(req.body.number), brand = cardBrand(number), { expMonth, expYear } = expiry(req.body.expMonth, req.body.expYear);
    const cvc = cvcValue(req.body.cvc, brand), holder = shortText(req.body.holder, '카드 소유자 이름', 100, true), nickname = shortText(req.body.nickname, '별칭', 60);
    const sessionId = owner(req.body.sessionId), addressId = requireAddress(req.body.addressId);
    const id = randomUUID(), at = new Date().toISOString();
    await mutate(async () => {
      requireOwner(sessionId);
      await saveSecret(`card-${id}`, { number, ...(cvc ? { cvc } : {}) } satisfies StoredCard, () => {
        requireOwner(sessionId);
        db.prepare('INSERT INTO feature_cards VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, sessionId, nickname, holder, brand, number.slice(-4), expMonth, expYear, cvc ? 1 : 0, requireAddress(addressId), at);
      }, true);
    });
    context.changed('cards', sessionId ?? undefined);
    res.status(201).json({ card: publicCard(getRow(id)!) });
  }));
  app.put('/api/cards/:id', route(async (req, res) => {
    const id = String(req.params.id);
    await mutate(async () => {
      const row = getRow(id);
      if (!row) throw new FeatureError(404, '카드를 찾을 수 없습니다.');
      requireOwner(row.session_id);
      const replacing = req.body.number !== undefined && req.body.number !== '';
      const number = replacing ? cardNumber(req.body.number) : undefined;
      const brand = number ? cardBrand(number) : row.brand;
      const { expMonth, expYear } = expiry(req.body.expMonth ?? row.exp_month, req.body.expYear ?? row.exp_year);
      const holder = req.body.holder === undefined ? row.holder : shortText(req.body.holder, '카드 소유자 이름', 100, true);
      const nickname = req.body.nickname === undefined ? row.nickname : shortText(req.body.nickname, '별칭', 60);
      const addressId = req.body.addressId === undefined ? row.address_id : requireAddress(req.body.addressId);
      const newCvc = cvcValue(req.body.cvc, brand);
      const removeCvc = req.body.removeCvc === true;
      const commit = (hasCvc: boolean) => {
        requireOwner(row.session_id);
        const result = db.prepare('UPDATE feature_cards SET nickname = ?, holder = ?, brand = ?, last4 = COALESCE(?, last4), exp_month = ?, exp_year = ?, has_cvc = ?, address_id = ?, updated_at = ? WHERE id = ?')
          .run(nickname, holder, brand, number ? number.slice(-4) : null, expMonth, expYear, hasCvc ? 1 : 0, addressId, new Date().toISOString(), id);
        if (result.changes !== 1) throw new FeatureError(409, '카드가 삭제되었습니다.');
      };
      if (!number && !newCvc && !removeCvc) { commit(!!row.has_cvc); return; }
      const stored = await vault.get<StoredCard>(`card-${id}`);
      if (!stored) throw new FeatureError(409, '보안 저장소에서 카드 정보를 찾을 수 없습니다. 카드 번호를 다시 입력하세요.');
      if (number && !newCvc && !removeCvc && stored.cvc) throw new FeatureError(400, '카드 번호를 바꾸면 보안 코드도 새로 입력하거나 삭제하세요.');
      const next: StoredCard = { number: number ?? stored.number, ...(removeCvc ? {} : newCvc ? { cvc: newCvc } : stored.cvc ? { cvc: stored.cvc } : {}) };
      await saveSecret(`card-${id}`, next, () => commit(!!next.cvc), false);
    });
    context.changed('cards');
    res.json({ card: publicCard(getRow(id)!) });
  }));
  app.delete('/api/cards/:id', route(async (req, res) => {
    const id = String(req.params.id);
    await mutate(async () => {
      if (!getRow(id)) throw new FeatureError(404, '카드를 찾을 수 없습니다.');
      await vault.delete(`card-${id}`);
      db.prepare('DELETE FROM feature_cards WHERE id = ?').run(id);
    });
    context.changed('cards');
    res.json({ removed: true });
  }));
  app.get('/api/cards/addresses/:id', route(async (req, res) => {
    const id = String(req.params.id);
    const row = db.prepare('SELECT id, updated_at AS updatedAt FROM feature_card_addresses WHERE id = ?').get(id) as { id: string; updatedAt: string } | undefined;
    if (!row) throw new FeatureError(404, '청구지 주소를 찾을 수 없습니다.');
    const fields = await vault.get<AddressFields>(`address-${id}`);
    if (!fields) throw new FeatureError(409, '보안 저장소에서 주소를 찾을 수 없습니다. 다시 입력하세요.');
    res.set('Cache-Control', 'no-store').json({ address: { ...fields, id, updatedAt: row.updatedAt } satisfies BillingAddress });
  }));
  app.post('/api/cards/addresses', route(async (req, res) => {
    const fields = addressFields(req.body), id = randomUUID(), at = new Date().toISOString();
    await mutate(() => saveSecret(`address-${id}`, fields, () => { db.prepare('INSERT INTO feature_card_addresses VALUES (?, ?, ?)').run(id, fields.label, at); }, true));
    context.changed('cards');
    res.status(201).json({ address: { ...fields, id, updatedAt: at } });
  }));
  app.put('/api/cards/addresses/:id', route(async (req, res) => {
    const id = String(req.params.id), fields = addressFields(req.body), at = new Date().toISOString();
    await mutate(async () => {
      if (!db.prepare('SELECT id FROM feature_card_addresses WHERE id = ?').get(id)) throw new FeatureError(404, '청구지 주소를 찾을 수 없습니다.');
      await saveSecret(`address-${id}`, fields, () => { db.prepare('UPDATE feature_card_addresses SET label = ?, updated_at = ? WHERE id = ?').run(fields.label, at, id); }, false);
    });
    context.changed('cards');
    res.json({ address: { ...fields, id, updatedAt: at } });
  }));
  app.delete('/api/cards/addresses/:id', route(async (req, res) => {
    const id = String(req.params.id);
    await mutate(async () => {
      await vault.delete(`address-${id}`);
      db.prepare('UPDATE feature_cards SET address_id = NULL WHERE address_id = ?').run(id);
      db.prepare('DELETE FROM feature_card_addresses WHERE id = ?').run(id);
    });
    context.changed('cards');
    res.json({ removed: true });
  }));
  app.get('/api/cards/uses', route((req, res) => {
    const sessionId = owner(req.query.sessionId);
    const uses = (db.prepare('SELECT id, card_id AS cardId, session_id AS sessionId, origin, filled, missing, error, at FROM feature_card_uses WHERE ? IS NULL OR session_id = ? ORDER BY at DESC LIMIT 100').all(sessionId, sessionId) as { filled: string; missing: string }[])
      .map(row => ({ ...row, filled: JSON.parse(row.filled), missing: JSON.parse(row.missing) }) as CardUse);
    res.set('Cache-Control', 'no-store').json({ uses });
  }));

  const visible = (sessionId: string) => db.prepare('SELECT * FROM feature_cards WHERE session_id IS NULL OR session_id = ? ORDER BY nickname, last4').all(sessionId) as unknown as CardRow[];
  const listTool: LocalTool = {
    name: 'list_payment_cards', risk: 'read', available: sessionId => !closing && visible(sessionId).length > 0,
    description: 'List saved payment cards available to this bot as masked metadata only (ID, label, brand, last 4 digits, expiry, whether a billing address is saved). Card numbers and security codes are never available to you.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_input, tool) {
      requireOwner(tool.sessionId);
      return { content: [{ type: 'text', text: JSON.stringify({ cards: visible(tool.sessionId).map(row => { const card = publicCard(row); return { id: card.id, label: card.label, brand: card.brand, last4: card.last4, expiry: `${String(card.expMonth).padStart(2, '0')}/${card.expYear}`, expired: expired(row), hasBillingAddress: !!card.addressId }; }) }) }] };
    },
  };
  const fillTool: LocalTool = {
    name: 'fill_payment_card', risk: 'external', available: sessionId => !closing && visible(sessionId).length > 0,
    description: 'After explicit user approval, fill one saved card into the checkout form open in this bot\'s computer browser. The active tab must be exactly targetOrigin (https). "card" must repeat the exact label from list_payment_cards so the approver sees which card is used. Optionally fills the saved billing address. Returns only which field kinds were filled; card values are never returned. Never submit or pay without the user\'s separate confirmation.',
    inputSchema: { type: 'object', required: ['cardId', 'card', 'targetOrigin'], additionalProperties: false, properties: {
      cardId: { type: 'string' }, card: { type: 'string', description: 'Exact label from list_payment_cards.' }, targetOrigin: { type: 'string', description: 'Checkout origin, e.g. https://shop.example.com' },
      includeBillingAddress: { type: 'boolean', default: false }, reason: { type: 'string', maxLength: 500 },
    } },
    prepare: input => ({ input, requireHuman: true }),
    async execute(input, tool) {
      requireOwner(tool.sessionId);
      const row = typeof input.cardId === 'string' ? getRow(input.cardId) : undefined;
      if (!row || row.session_id && row.session_id !== tool.sessionId) throw new FeatureError(404, '이 봇이 사용할 수 있는 카드가 아닙니다.');
      if (input.card !== publicCard(row).label) throw new FeatureError(409, '승인된 카드 라벨이 실제 카드와 다릅니다. list_payment_cards로 다시 확인하세요.');
      if (expired(row)) throw new FeatureError(409, '만료된 카드입니다. 카드 정보를 갱신하세요.');
      let origin: string;
      try {
        const url = new URL(String(input.targetOrigin));
        const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
        if (!(url.protocol === 'https:' || url.protocol === 'http:' && local) || url.username || url.password || url.origin !== String(input.targetOrigin).replace(/\/$/, '')) throw new Error();
        origin = url.origin;
      } catch { throw new FeatureError(400, 'targetOrigin은 https://shop.example.com 형식의 정확한 출처여야 합니다.'); }
      const record = (filled: string[], missing: string[], error: string | null) => db.prepare('INSERT INTO feature_card_uses VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), row.id, tool.sessionId, origin, JSON.stringify(filled), JSON.stringify(missing), error, new Date().toISOString());
      try {
        const stored = await vault.get<StoredCard>(`card-${row.id}`);
        if (!stored?.number) throw new FeatureError(409, '보안 저장소에서 카드 정보를 찾을 수 없습니다. 카드를 다시 저장하세요.');
        const month = String(row.exp_month).padStart(2, '0'), year = String(row.exp_year);
        const fields: { kind: SecureFillKind; value: string }[] = [
          { kind: 'cc-number', value: stored.number }, { kind: 'cc-exp', value: `${month}/${year.slice(-2)}` }, { kind: 'cc-exp-month', value: month }, { kind: 'cc-exp-year', value: year }, { kind: 'cc-name', value: row.holder },
          ...(stored.cvc ? [{ kind: 'cc-csc' as const, value: stored.cvc }] : []),
        ];
        if (input.includeBillingAddress === true) {
          if (!row.address_id) throw new FeatureError(409, '이 카드에는 저장된 청구지 주소가 없습니다.');
          const address = await vault.get<AddressFields>(`address-${row.address_id}`);
          if (!address) throw new FeatureError(409, '보안 저장소에서 청구지 주소를 찾을 수 없습니다.');
          const extra: [SecureFillKind, string][] = [['name', address.name || row.holder], ['street-address', [address.line1, address.line2].filter(Boolean).join(', ')], ['address-line1', address.line1], ['address-line2', address.line2], ['address-level2', address.city], ['address-level1', address.region], ['postal-code', address.postalCode], ['country', address.country], ['tel', address.phone]];
          for (const [kind, value] of extra) if (value) fields.push({ kind, value });
        }
        requireOwner(tool.sessionId);
        tool.signal.throwIfAborted();
        const result = await fill(context, tool.sessionId, { origin, fields, signal: tool.signal });
        record(result.filled, result.missing, null);
        context.changed('cards', tool.sessionId);
        return { content: [{ type: 'text', text: JSON.stringify({ card: publicCard(row).label, origin, filled: result.filled, missing: result.missing, note: 'Values were entered into the page only. Ask the user before submitting payment.' }) }] };
      } catch (error) {
        record([], [], error instanceof FeatureError ? error.message : '입력 실패');
        throw error;
      }
    },
  };
  for (const tool of [listTool, fillTool]) { if (context.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`); context.tools.set(tool.name, tool); }
  const cleanup = async (sessionId: string) => {
    retiring.add(sessionId);
    try {
      await mutate(async () => {
        for (const { id } of db.prepare('SELECT id FROM feature_cards WHERE session_id = ?').all(sessionId) as { id: string }[]) await vault.delete(`card-${id}`);
        db.prepare('DELETE FROM feature_cards WHERE session_id = ?').run(sessionId);
        db.prepare('DELETE FROM feature_card_uses WHERE session_id = ?').run(sessionId);
      });
    } finally { retiring.delete(sessionId); }
  };
  context.beforeDeleteSession.add(cleanup);
  return { async close() {
    closing = true;
    for (const tool of [listTool, fillTool]) if (context.tools.get(tool.name) === tool) context.tools.delete(tool.name);
    context.beforeDeleteSession.delete(cleanup);
    await pending;
  } };
}
