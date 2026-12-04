import { useEffect, useRef, useState } from 'react';

const API = `${import.meta.env.VITE_API_BASE_URL || ''}/api/settings/guest-message-templates`;
const LABELS = {
  review_follow_up: 'Rating follow-up',
  booking_fletcher: 'Booking welcome · Fletcher Bend',
  booking_airport: 'Booking welcome · Airport',
  return_home: 'Return instructions · Home',
  return_airport: 'Return instructions · Airport',
  return_other: 'Return instructions · Other',
  day_after_check_in: 'Day-after trip check-in',
};

async function request(url, options) {
  const response = await fetch(url, { credentials: 'include', ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not update templates');
  return data;
}

export default function GuestMessageTemplatesPanel() {
  const [data, setData] = useState(null);
  const [template, setTemplate] = useState('review_follow_up');
  const [drafts, setDrafts] = useState({});
  const [variable, setVariable] = useState('guest_first_name');
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);
  const editor = useRef(null);
  const text = drafts[template] ?? data?.templates[template] ?? '';

  useEffect(() => {
    const controller = new AbortController();
    request(API, { signal: controller.signal }).then(setData).catch(error => {
      if (!controller.signal.aborted) setStatus(error.message);
    });
    return () => controller.abort();
  }, []);

  function edit(value) {
    setDrafts(current => ({ ...current, [template]: value }));
    setStatus('');
  }

  function insertVariable() {
    const field = editor.current;
    const { selectionStart, selectionEnd } = field;
    const token = `{{${variable}}}`;
    if (text.length - (selectionEnd - selectionStart) + token.length > 6000) return;
    field.setRangeText(token, selectionStart, selectionEnd, 'end');
    edit(field.value);
    field.focus();
  }

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setStatus('');
    try {
      await request(`${API}/${template}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      setData(current => ({ ...current, templates: { ...current.templates, [template]: text } }));
      setStatus('Template saved.');
    } catch (error) {
      setStatus(error.message);
    } finally {
      setSaving(false);
    }
  }

  return <section className="panel">
    <div className="panel-header"><h2>Guest Message Templates</h2></div>
    {data ? <form className="settings-form" onSubmit={save}>
      <p>Templates fill drafts for you to review and send in Turo.</p>
      <label className="settings-field">
        Template
        <select value={template} disabled={saving} onChange={event => {
          setTemplate(event.target.value);
          setStatus('');
        }}>
          {Object.entries(LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      <label className="settings-field">
        Message
        <textarea ref={editor} className="settings-textarea" rows={12} maxLength={6000}
          value={text} disabled={saving} onChange={event => edit(event.target.value)} required />
      </label>
      <div className="settings-form-actions">
        <label className="settings-field">
          Variable
          <select value={variable} onChange={event => setVariable(event.target.value)}>
            {data.variables.map(name => <option key={name} value={name}>{name.replaceAll('_', ' ')}</option>)}
          </select>
        </label>
        <button className="settings-action-btn secondary" type="button" disabled={saving} onClick={insertVariable}>
          Insert variable
        </button>
        <button className="settings-action-btn secondary" type="button" disabled={saving} onClick={() => edit(data.defaults[template])}>
          Load default text
        </button>
        <button className="settings-action-btn" type="submit" disabled={saving || !text.trim() || text === data.templates[template]}>
          {saving ? 'Saving…' : 'Save template'}
        </button>
      </div>
    </form> : !status && <p role="status">Loading templates…</p>}
    {status && <p className="settings-message" role="status">{status}</p>}
  </section>;
}
