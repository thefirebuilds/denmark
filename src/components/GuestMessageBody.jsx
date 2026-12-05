import { splitGuestMessage, splitGuestThread } from "../utils/guestMessageDisplay";

const receivedTimeFormat = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

function BookedTrip({ trip }) {
  if (!trip) return null;

  return (
    <div className="message-booking-task">
      <div className="message-booking-title">Booked trip <span>{trip.vehicle}</span></div>
      <dl className="message-guest-trip-details">
        {[
          ["Trip start", trip.start],
          ["Trip end", trip.end],
          ["You earn", trip.earnings],
          ["Distance included", trip.distance],
        ].filter(([, value]) => value).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export default function GuestMessageBody({ body }) {
  const { text, trip } = splitGuestMessage(body);

  return (
    <div className="message-guest-body">
      <p className="message-guest-text">{text}</p>
      <BookedTrip trip={trip} />
    </div>
  );
}

export function GuestMessageThread({ messages, unreadCount }) {
  const { entries, trip } = splitGuestThread(messages);

  return (
    <div className="message-booking-task">
      <div className="message-booking-title">
        Guest conversation <span>{unreadCount} unread</span>
      </div>
      <div className="message-guest-thread">
        {entries.map(entry => {
          const receivedAt = new Date(entry.timestamp || entry.notification_created_at || "");
          return (
            <div key={entry.id} className="message-guest-thread">
              {Number.isFinite(receivedAt.getTime()) && (
                <time className="message-time" dateTime={receivedAt.toISOString()}>
                  {receivedTimeFormat.format(receivedAt)}
                </time>
              )}
              <p className="message-guest-text">{entry.text}</p>
            </div>
          );
        })}
      </div>
      <BookedTrip trip={trip} />
    </div>
  );
}
