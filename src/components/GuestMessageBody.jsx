import { splitGuestMessage } from "../utils/guestMessageDisplay";

export default function GuestMessageBody({ body }) {
  const { text, trip } = splitGuestMessage(body);

  return (
    <div className="message-guest-body">
      <p className="message-guest-text">{text}</p>
      {trip && (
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
      )}
    </div>
  );
}
