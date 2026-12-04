import { useEffect, useState } from 'react';
import guestMessageTemplates from '../../shared/guestMessageTemplates.json';
import { interpolateGuestMessage } from '../../shared/renderGuestMessage.mjs';

export default function ReturnMessageDraft({ message, replyUrl, onDismiss }) {
  const isBooking = message.type === 'booking_message_required';
  const isReview = message.type === 'review_message_required';
  const kind = isBooking ? 'booking' : isReview ? 'review' : 'return';
  const initialDraft = message[`${kind}_message_draft`] || (isReview
    ? interpolateGuestMessage(guestMessageTemplates.review_follow_up, message)
    : '');
  const [editedDraft, setDraft] = useState(null);
  const draft = editedDraft ?? initialDraft;
  const title = isBooking ? 'Booking welcome' : isReview ? 'Message to send to the guest' : 'Return instructions';
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setDraft(null); setEditing(false); setNotice(''); }, [message.id]);

  async function resolveReminder(action = 'dismiss') {
    setBusy(true);
    setNotice('');
    try {
      const endpoint = action === 'rated' ? 'rating-received' : 'ack';
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL || ''}/api/messages/${kind}-message/${message.trip_id}/${endpoint}`, {
        method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isBooking ? { tripStart: message.trip_start } : {
          tripEnd: message.trip_end,
          ...(action === 'sent' ? { sent: true } : {}),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not update reminder');
      onDismiss();
    } catch (error) { setNotice(error.message || 'Could not update reminder'); }
    finally { setBusy(false); }
  }

  return <div className="message-booking-task message-draft-reminder" onClick={event => event.stopPropagation()}>
    <p>{isReview
      ? 'Denmark has not detected a guest rating. Confirm the trip has ended and check Turo before sending.'
      : 'Review and copy this draft, then send it in the guest conversation.'}</p>
    {isReview && !editing ? (
      <div>
        <strong>{title}</strong>
        <div className="message-draft-preview">{draft}</div>
      </div>
    ) : <>
      <label htmlFor={`${kind}-draft-${message.trip_id}`}>{title}</label>
      <textarea id={`${kind}-draft-${message.trip_id}`} rows={isReview ? 9 : 14} value={draft}
        style={{ width: '100%', boxSizing: 'border-box' }}
        onChange={event => setDraft(event.target.value)} />
    </>}
    <div className="message-inline-actions">
      <button type="button" className="message-action" disabled={!draft.trim()} onClick={async () => {
        try { await navigator.clipboard.writeText(draft); setNotice('Copied. Paste into the guest conversation to send.'); }
        catch { setNotice('Select and copy the draft text above.'); }
      }}>Copy message</button>
      {isReview && <button type="button" className="message-action" onClick={() => setEditing(current => !current)}>
        {editing ? 'Done editing' : 'Edit draft'}
      </button>}
      {replyUrl && <a className="message-action" href={replyUrl} target="_blank" rel="noreferrer">Open guest conversation</a>}
      {isReview ? <>
        <button type="button" className="message-action" disabled={busy} onClick={() => resolveReminder('sent')}>
          Mark as sent
        </button>
        <button type="button" className="message-action" disabled={busy} onClick={() => resolveReminder('rated')}>
          Rating received
        </button>
      </> : <button type="button" className="message-action" disabled={busy} onClick={() => resolveReminder()}>
        {busy ? 'Dismissing…' : 'Dismiss reminder'}
      </button>}
    </div>
    {notice && <p role="status">{notice}</p>}
  </div>;
}
