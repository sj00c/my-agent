import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Check, ChevronDown, CircleAlert, LoaderCircle, X } from 'lucide-react';
import type { ModelCatalog, Provider } from '../../shared/types';
import { EFFORT_LABELS, isModelInput, type Effort } from '../../shared/models';
import { api, errorMessage } from './use-session';
import { useEscapeLayer } from './escapeStack';
import './model-picker.css';
import { ProviderIcon } from './Icons';

interface Props {
  provider: Provider;
  model?: string;
  effort?: Effort;
  disabled?: boolean;
  onChange: (model: string | undefined, effort: Effort | undefined) => void;
}

export default function ModelPicker({ provider, model, effort, disabled = false, onChange }: Props) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [custom, setCustom] = useState(model ?? '');
  const [customError, setCustomError] = useState('');
  const providerName = provider === 'claude' ? 'Claude' : 'Codex';
  const currentCatalog = catalog?.provider === provider ? catalog : null;
  const selected = currentCatalog?.models.find(option => option.id === model);
  /** Effort levels of the chosen model; "자동" uses the SDK's `default` row when it lists one. */
  const effortsOf = (id: string | undefined) => currentCatalog?.models.find(option => option.id === (id ?? 'default'))?.efforts ?? [];
  const efforts = effortsOf(model);
  const defaultEffort = currentCatalog?.models.find(option => option.id === (model ?? 'default'))?.defaultEffort;
  const label = `${model ? selected?.name ?? model : '자동 · SDK 기본값'}${effort ? ` · 사고 ${EFFORT_LABELS[effort]}` : ''}`;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setCatalog(null);
    setOpen(false);
    void api<ModelCatalog>(`/api/models/${provider}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setCatalog(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [provider]);

  useEffect(() => { setCustom(model ?? ''); setCustomError(''); }, [model, provider]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  function choose(value: string | undefined) {
    if (disabled) return;
    setOpen(false);
    trigger.current?.focus();
    // An effort the new model does not take is dropped instead of being sent to it.
    const kept = effort && effortsOf(value).includes(effort) ? effort : undefined;
    if (value !== model || kept !== effort) onChange(value, kept);
  }

  function chooseEffort(value: Effort | undefined) {
    if (disabled || value === effort) return;
    onChange(model, value);
  }

  useEscapeLayer(open && !disabled, () => { setOpen(false); trigger.current?.focus(); }, 'menu');

  function applyCustom() {
    const value = custom.trim();
    if (!value || !isModelInput(value)) { setCustomError('제어 문자 없이 1~150자의 모델 ID를 입력하세요.'); return; }
    choose(value);
  }

  function moveOption(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
    const current = options.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    event.preventDefault();
    options[next]?.focus();
  }

  return (
    <div className="model-picker" ref={root} onBlur={event => {
      if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
      <button ref={trigger} type="button" className={`model-picker-trigger ${open ? 'is-open' : ''}`} disabled={disabled}
        aria-label={`${providerName} 모델 선택: ${label}`} aria-haspopup="dialog" aria-expanded={open} aria-controls={`${id}-panel`}
        title={`${providerName} · ${model ?? 'SDK 자동 선택'}${effort ? ` · 사고 수준 ${EFFORT_LABELS[effort]}` : ''} · 모델 변경`}
        onClick={() => setOpen(value => !value)} onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); }
        }}>
        <span className={`model-picker-provider ${provider}`}><ProviderIcon provider={provider} size={22} />{providerName}</span>
        <span className="model-picker-current">{label}</span><ChevronDown size={14} />
      </button>
      {open && !disabled && <div ref={panel} id={`${id}-panel`} className="model-picker-panel" role="dialog" aria-label={`${providerName} 모델 선택`}>
        <div className="model-picker-heading"><div><strong>모델 선택</strong><small>{providerName} · 다음 메시지부터 적용</small></div>
          <button type="button" className="model-picker-close" aria-label="모델 선택 닫기" onClick={() => { setOpen(false); trigger.current?.focus(); }}><X size={16} /></button>
        </div>
        <div className="model-picker-options" role="menu" aria-label={`${providerName} 모델`} onKeyDown={moveOption}>
          <button type="button" role="menuitemradio" aria-checked={!model} className="model-picker-option" onClick={() => choose(undefined)}>
            <span><strong>자동 <em>SDK 기본값</em></strong><small>모델을 지정하지 않습니다. SDK의 기본값 또는 이어진 대화 설정을 사용합니다.</small></span>{!model && <Check size={16} />}
          </button>
          {currentCatalog?.models.filter(option => option.id !== 'default').map(option => <button type="button" role="menuitemradio" aria-checked={model === option.id} className="model-picker-option" key={option.id} title={option.description} onClick={() => choose(option.id)}>
            <span><strong>{option.name}</strong><code>{option.id}</code></span>{model === option.id && <Check size={16} />}
          </button>)}
          {model && !selected && <button type="button" role="menuitemradio" aria-checked="true" className="model-picker-option" onClick={() => choose(model)}><span><strong>직접 지정한 모델</strong><code>{model}</code></span><Check size={16} /></button>}
        </div>
        <div className="model-picker-effort" role="radiogroup" aria-label="사고 수준">
          <span>사고 수준</span>
          {efforts.length ? <div>
            <button type="button" role="radio" aria-checked={!effort} onClick={() => chooseEffort(undefined)} title="모델 기본값을 씁니다">기본{defaultEffort ? `(${EFFORT_LABELS[defaultEffort]})` : ''}</button>
            {efforts.map(level => <button type="button" role="radio" key={level} aria-checked={effort === level} onClick={() => chooseEffort(level)}>{EFFORT_LABELS[level]}</button>)}
          </div> : <small>{provider === 'claude' && !currentCatalog?.fetchedAt ? 'Claude 봇이 한 번 실행되면 정확한 모델 버전과 사고 수준을 고를 수 있습니다.' : '이 모델은 사고 수준을 고를 수 없습니다.'}</small>}
        </div>
        {loading && <p className="model-picker-feedback" role="status"><LoaderCircle size={14} className="spin" />모델 목록 불러오는 중</p>}
        {error && <p className="model-picker-feedback is-error" role="alert"><CircleAlert size={14} />목록을 불러오지 못했습니다: {error}</p>}
        <div className="model-picker-custom">
          <label htmlFor={`${id}-custom`}>모델 ID 직접 입력 <span>고급</span></label>
          <div><input id={`${id}-custom`} value={custom} maxLength={150} placeholder="정확한 모델 ID" autoComplete="off" spellCheck={false}
            aria-invalid={Boolean(customError)} aria-describedby={customError ? `${id}-error` : undefined}
            onChange={event => { setCustom(event.target.value); setCustomError(''); }}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); applyCustom(); } }} />
            <button type="button" disabled={!custom.trim()} onClick={applyCustom}>적용</button></div>
          {customError && <p id={`${id}-error`} className="model-picker-feedback is-error" role="alert">{customError}</p>}
        </div>
        <div className="model-picker-source">
          {currentCatalog && <><span>출처: {currentCatalog.sourceUrl ? <a href={currentCatalog.sourceUrl} target="_blank" rel="noreferrer">{currentCatalog.source}</a> : currentCatalog.source}</span>
            {currentCatalog.fetchedAt && <span>캐시 갱신: {new Date(currentCatalog.fetchedAt).toLocaleString()}</span>}<p>{currentCatalog.notice}</p></>}
          {!currentCatalog && <p>계정의 모델 사용 권한은 SDK 실행 시 확인됩니다.</p>}
        </div>
      </div>}
    </div>
  );
}
