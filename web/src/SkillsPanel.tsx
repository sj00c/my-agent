import { useEffect, useState } from 'react';
import { Icon } from './Icon';
import type { AutomationPreview, Skill } from '../../shared/automation';
import type { BrowserRecording } from '../../shared/computer';
import './automation-panel.css';

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
type Draft = Pick<Skill, 'name' | 'instructions' | 'requirements' | 'approvalBoundaries' | 'enabled' | 'sessionIds' | 'steps'>;
const blank = (): Draft => ({ name: '', instructions: '', requirements: '', approvalBoundaries: 'Ask for approval before external messages, purchases, destructive changes, or host actions.', enabled: true, sessionIds: null, steps: [] });

export function SkillsPanel({ sessionId }: { sessionId: string | null }) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [draft, setDraft] = useState<Draft>(blank);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [preview, setPreview] = useState('');
  const [recordings, setRecordings] = useState<BrowserRecording[]>([]);
  const [recordingId, setRecordingId] = useState('');
  const [recordingsLoaded, setRecordingsLoaded] = useState(false);
  const load = async () => { const data = await request<{ skills: Skill[] }>('/api/skills'); setSkills(data.skills); };
  useEffect(() => { let alive = true; request<{ skills: Skill[] }>('/api/skills').then(data => { if (alive) setSkills(data.skills); }).catch(reason => { if (alive) setError(String(reason)); }); return () => { alive = false; }; }, []);
  useEffect(() => { setRecordings([]); setRecordingId(''); setRecordingsLoaded(false); setPreview(''); }, [sessionId]);
  const act = async (operation: () => Promise<void>) => { setBusy(true); setError(''); setNotice(''); try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); } };
  const select = (skill: Skill) => { setEditing(skill.id); setDraft({ name: skill.name, instructions: skill.instructions, requirements: skill.requirements, approvalBoundaries: skill.approvalBoundaries, enabled: skill.enabled, sessionIds: skill.sessionIds, steps: skill.steps.map(step => ({ ...step })) }); setPreview(''); setNotice(''); };
  const reset = () => { setEditing(null); setDraft(blank()); setPreview(''); setNotice(''); };
  const save = () => act(async () => {
    const data = await request<{ skill: Skill }>(editing ? `/api/skills/${editing}` : '/api/skills', editing ? 'PATCH' : 'POST', draft);
    await load(); select(data.skill); setNotice('Skill saved. Invoke with /' + data.skill.name + ' in an enabled bot.');
  });
  const run = (test: boolean) => act(async () => {
    if (!editing || !sessionId) throw new Error('Save the skill and select a bot first.');
    const data = await request<AutomationPreview & { queued?: boolean; turnId?: string }>(`/api/skills/${editing}/run`, 'POST', { sessionId, input, test });
    if (test) { setPreview(data.preview); setNotice(data.notice); }
    else setNotice(data.queued ? 'Queued in the selected conversation; not completed yet.' : 'Submitted to the selected conversation. Follow its progress there.');
  });
  const loadRecordings = () => act(async () => {
    if (!sessionId) throw new Error('Select a bot first.');
    const data = await request<{ recordings: BrowserRecording[] }>(`/api/computer/${encodeURIComponent(sessionId)}/recordings`);
    setRecordings(data.recordings); setRecordingId(data.recordings[0]?.id ?? ''); setRecordingsLoaded(true);
  });
  const sendForLearning = () => {
    const recording = recordings.find(item => item.id === recordingId);
    if (!sessionId || !recording || recording.stoppedAt === null) return;
    if (!window.confirm('Send this stopped demonstration to the selected bot for learning? This starts a real model turn. Saving a skill still requires normal tool approval; no workflow actions should be replayed.')) return;
    void act(async () => {
      const data = await request<{ queued: boolean; turnId: string; notice: string }>('/api/skills/learn', 'POST', { sessionId, recordingId, confirmed: true });
      setNotice(`${data.queued ? 'Learning turn queued. ' : ''}${data.notice} Follow the selected conversation, then refresh Skills to review the saved result.`);
    });
  };
  const importRecording = () => {
    const recording = recordings.find(item => item.id === recordingId);
    if (!recording) return;
    const steps = recording.steps.map(step => ({ action: step.action, detail: [step.operation ? `Tab operation: ${step.operation}` : '', step.url ? `URL: ${step.url}` : '', step.selector ? `Selector: ${step.selector}` : '', step.x !== undefined && step.y !== undefined ? `Recorded position: (${step.x}, ${step.y}); verify current target before acting.` : '', step.key ? `Key: ${step.key}` : '', step.deltaX !== undefined || step.deltaY !== undefined ? `Scroll: ${step.deltaX ?? 0}, ${step.deltaY ?? 0}` : '', step.redacted || step.action === 'type' ? 'User input was redacted. Ask the user to provide the required value securely; do not guess or store credentials.' : step.text ? `Text: ${step.text}` : '', `Recorded tab: ${step.tabId}`].filter(Boolean).join('\n') }));
    setDraft(previous => ({ ...previous, instructions: previous.instructions || 'Repeat the reviewed browser workflow below. Check each target against the live page. Stop on unexpected state or missing requirements. Ask before external or irreversible actions.', steps }));
    setNotice('Concrete recorded actions imported, not ML-inferred. Review and edit every step, requirements and approval boundaries before saving.');
  };
  const canUse = editing !== null && sessionId !== null && draft.enabled && (draft.sessionIds === null || draft.sessionIds.includes(sessionId));
  const editingOwner = editing ? skills.find(skill => skill.id === editing)?.owner : null;
  return <section className="automation-panel" aria-label="Reusable skills">
    <header className="automation-heading"><div><h2><Icon name="book-open" size={20} />Skills</h2><p>Reusable instructions, requirements and reviewed demonstrations.</p></div><button type="button" onClick={reset} disabled={busy}><Icon name="plus" size={16} />New</button><button type="button" onClick={() => void act(load)} disabled={busy} aria-label="Refresh skills"><Icon name="refresh" size={16} /></button></header>
    {error && <p className="automation-message" role="alert">{error}</p>}{notice && <p className="automation-message" role="status">{notice}</p>}
    <div className="automation-layout"><aside className="automation-list" aria-label="Saved skills">{skills.length === 0 && <p>No saved skills. Create instructions or import a browser demonstration.</p>}{skills.map(skill => <button type="button" key={skill.id} className={editing === skill.id ? 'selected' : ''} onClick={() => select(skill)} disabled={busy}><strong>/{skill.name}</strong><small>{skill.enabled ? 'Enabled' : 'Disabled'} · {skill.sessionIds === null ? 'All bots' : `${skill.sessionIds.length} bot(s)`}{skill.owner ? ` · ${skill.owner}` : ''}</small><span>{skill.instructions.slice(0, 100)}</span></button>)}</aside>
      <div className="automation-editor"><form onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>Slash command name<input required pattern="[a-z][a-z0-9-]*" maxLength={64} value={draft.name} placeholder="weekly-review" onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label>Instructions<textarea required rows={6} maxLength={24000} value={draft.instructions} onChange={event => setDraft({ ...draft, instructions: event.target.value })} /></label>
        <label>Requirements<textarea rows={3} maxLength={8000} value={draft.requirements} placeholder="Required account, files, input, prerequisites…" onChange={event => setDraft({ ...draft, requirements: event.target.value })} /></label>
        <label>Approval boundaries<textarea rows={3} maxLength={8000} value={draft.approvalBoundaries} onChange={event => setDraft({ ...draft, approvalBoundaries: event.target.value })} /></label>
        <p className="automation-help">These instructions never bypass the platform’s action approvals. Do not put credentials in a skill.</p>
        {editingOwner && <p className="automation-help">이 스킬은 <code>{editingOwner}</code>가 설치·관리합니다. 직접 수정해도 되지만 해당 패키지/템플릿을 업데이트하면 덮어쓰일 수 있습니다.</p>}
        <div className="automation-row"><label className="automation-check"><input type="checkbox" checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />Enabled</label><label>Bot scope<select value={draft.sessionIds === null ? 'global' : 'selected'} onChange={event => setDraft({ ...draft, sessionIds: event.target.value === 'global' ? null : sessionId ? [sessionId] : [] })}><option value="global">All bots</option><option value="selected" disabled={!sessionId}>Selected bot only</option></select></label></div>
        {draft.sessionIds !== null && <p className="automation-help">Enabled bot IDs: {draft.sessionIds.join(', ') || 'None'}. Changing scope to selected bot replaces this list.</p>}
        <details className="automation-details"><summary>Teach from a browser demonstration</summary><p>Start and stop recording in the Computer panel, then load a recording here. Either import concrete steps for manual review, or explicitly send a stopped recording to the bot to prepare and save a reusable skill through its approved tools. Sending alone does not mean a skill has been learned or saved. Typed input is redacted.</p><button type="button" onClick={() => void loadRecordings()} disabled={!sessionId || busy}>Load recordings</button>{recordingsLoaded && !recordings.length && <p>No recordings saved for this bot.</p>}{recordings.length > 0 && <><label>Recording<select value={recordingId} onChange={event => setRecordingId(event.target.value)}>{recordings.map(item => <option key={item.id} value={item.id}>{new Date(item.startedAt).toLocaleString()} · {item.steps.length} steps{item.stoppedAt === null ? ' · recording' : ''}</option>)}</select></label><div className="automation-actions"><button type="button" disabled={!recordingId || busy} onClick={importRecording}>Import steps for review</button><button type="button" disabled={busy || !sessionId || !recordings.some(item => item.id === recordingId && item.stoppedAt !== null && item.steps.length > 0)} onClick={sendForLearning}>Send recording to bot for learning</button></div><p className="automation-help">Stop active recordings in the Computer panel first. Learning uses a real model turn and normal save-tool approval; inspect the conversation and saved skill before running it.</p></>}</details>
        {draft.steps.length > 0 && <fieldset className="automation-steps"><legend>Review demonstration steps</legend>{draft.steps.map((step, index) => <div key={index}><label>Step {index + 1} action<input value={step.action} maxLength={100} onChange={event => setDraft({ ...draft, steps: draft.steps.map((item, itemIndex) => itemIndex === index ? { ...item, action: event.target.value } : item) })} /></label><label>Concrete instruction<textarea rows={3} value={step.detail} maxLength={4000} onChange={event => setDraft({ ...draft, steps: draft.steps.map((item, itemIndex) => itemIndex === index ? { ...item, detail: event.target.value } : item) })} /></label><button type="button" onClick={() => setDraft({ ...draft, steps: draft.steps.filter((_, itemIndex) => index !== itemIndex) })}>Remove step {index + 1}</button></div>)}</fieldset>}
        <div className="automation-actions"><button type="submit" disabled={busy}><Icon name="save" size={16} />{editing ? 'Save changes' : 'Save skill'}</button>{editing && <button type="button" disabled={busy} onClick={() => { if (window.confirm('Delete this saved skill?')) void act(async () => { await request(`/api/skills/${editing}`, 'DELETE'); await load(); reset(); }); }}><Icon name="trash" size={16} />Delete</button>}</div>
      </form>
      <section className="automation-use"><h3>Use saved skill</h3><p>Save changes before previewing or running. The selected bot receives the saved version.</p><label>Input for this run<textarea rows={3} maxLength={24000} value={input} onChange={event => setInput(event.target.value)} /></label><div className="automation-actions"><button type="button" disabled={busy || !canUse} onClick={() => void run(true)}>Safe test: preview</button><button type="button" disabled={busy || !canUse} onClick={() => void run(false)}><Icon name="play" size={16} />Run in selected bot</button></div>{!sessionId && <p>Select a bot to test or run.</p>}{preview && <pre className="automation-preview">{preview}</pre>}</section>
      </div></div>
  </section>;
}
