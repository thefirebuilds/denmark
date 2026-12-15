import { useEffect, useState } from "react";

function formatCurrency(value) {
  const num = Number(value ?? 0);
  return num.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatDateTime(value, timeZone) {
  if (!value) return "--";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
    ...(timeZone && { timeZoneName: "short" }),
  });
}

function formatTollTripTiming(occurredAt, trip) {
  if (!occurredAt || !trip.trip_start || !trip.trip_end) return null;
  const occurred = new Date(occurredAt).getTime();
  const start = new Date(trip.trip_start).getTime();
  const end = new Date(trip.trip_end).getTime();
  if (![occurred, start, end].every(Number.isFinite) || end < start) return null;

  if (occurred >= start && occurred <= end) return "Within scheduled trip";
  const beforeStart = occurred < start;
  const minutes = (beforeStart ? start - occurred : occurred - end) / 60000;
  const duration = minutes < 1 ? "Less than 1 min" : `${Math.floor(minutes)} min`;
  const boundary = beforeStart ? "before scheduled start" : "after scheduled end";
  return `${duration} ${boundary}${minutes > 60 ? " · More than 1 hour outside trip" : ""}`;
}

function formatRelativeTime(value) {
  if (!value) return "--";
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return "--";
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function formatBilledStatus(value) {
  if (!value) return "Billing date unavailable";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Billing date unavailable";
  return `Billed ${date.toLocaleDateString("en-US", {
    month: "numeric",
    day: "numeric",
    year: "2-digit",
  })}`;
}

function formatTripLabel(item) {
  if (item?.reservation_id && item?.guest_name) {
    return `Reservation #${item.reservation_id} - ${item.guest_name}`;
  }
  if (item?.reservation_id) return `Reservation #${item.reservation_id}`;
  if (item?.guest_name) return item.guest_name;
  return "Unknown trip";
}

function formatVehicleLabel(item) {
  const nickname =
    item?.vehicle_nickname ||
    item?.matched_vehicle_nickname ||
    item?.vehicle_name;
  const plate =
    item?.vehicle_plate || item?.license_plate || item?.matched_vehicle_plate;
  if (nickname && plate) return `${nickname} - ${plate}`;
  return nickname || plate || "Unknown vehicle";
}

function groupTripsByVehicle(trips) {
  const groups = new Map();

  for (const trip of trips || []) {
    const label = formatVehicleLabel(trip);
    const key = String(label || "Unknown vehicle").trim().toLowerCase();
    const current = groups.get(key) || {
      key,
      vehicle_label: label || "Unknown vehicle",
      trips: [],
      total_delta: 0,
    };

    current.trips.push(trip);
    current.total_delta += Number(trip?.loss_amount || 0);
    groups.set(key, current);
  }

  return [...groups.values()].sort((a, b) => {
    if (a.vehicle_label === "Unknown vehicle" && b.vehicle_label !== "Unknown vehicle") {
      return 1;
    }
    if (b.vehicle_label === "Unknown vehicle" && a.vehicle_label !== "Unknown vehicle") {
      return -1;
    }
    return Number(b.total_delta || 0) - Number(a.total_delta || 0);
  });
}

export default function TollAuditDrawer({
  open,
  loading = false,
  error = null,
  detail = null,
  focus = "unattributed",
  assigningChargeId = null,
  onAssignTrip = null,
  ignoringPostBillingTripId = null,
  onIgnorePostBillingTrip = null,
  reconcilingTripId = null,
  onReconcileTollInvoices = null,
  onClose,
}) {
  const [selectedTripByCharge, setSelectedTripByCharge] = useState({});

  useEffect(() => {
    if (!open) return undefined;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  if (!open) return null;

  function updateSelectedTrip(chargeId, tripId) {
    setSelectedTripByCharge((prev) => ({
      ...prev,
      [chargeId]: tripId,
    }));
  }

  async function handleAssignTrip(charge) {
    if (!onAssignTrip) return;
    const selectedValue = selectedTripByCharge[charge.toll_charge_id] || "";
    if (!selectedValue) return;
    const saved = await onAssignTrip(charge.toll_charge_id, selectedValue, charge.matched_trip?.trip_id);
    if (saved) updateSelectedTrip(charge.toll_charge_id, "");
  }

  function renderAssignment(charge) {
    const selectedTrip = selectedTripByCharge[charge.toll_charge_id] || "";
    const busy = assigningChargeId != null || ignoringPostBillingTripId != null;
    return (
      <div className="toll-audit-assign">
        <label className="toll-audit-assign__label">
          {charge.matched_trip ? "Move charge to" : "Likely trip"}
          <select
            className="toll-audit-assign__select"
            value={selectedTrip}
            disabled={busy}
            onChange={(event) => updateSelectedTrip(charge.toll_charge_id, event.target.value)}
          >
            <option value="">Select trip</option>
            <option value="__off_trip__">Off trip / host use</option>
            {(charge.candidate_trips || []).map((trip) => (
              <option key={trip.trip_id} value={trip.trip_id}>
                {formatTripLabel(trip)} · {formatDateTime(trip.trip_start, "America/Chicago")}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="toll-audit-assign__button"
          onClick={() => handleAssignTrip(charge)}
          disabled={busy || !selectedTrip}
        >
          {assigningChargeId === charge.toll_charge_id ? "Saving..." : charge.matched_trip ? "Reassign" : "Assign"}
        </button>
      </div>
    );
  }

  function renderAttributedCharge(charge) {
    const location = [charge.facility_name, charge.plaza_name].filter(Boolean).join(" · ");
    const timing = formatTollTripTiming(charge.trxn_at, charge.matched_trip);
    return (
      <li key={charge.toll_charge_id}>
        <div className="toll-audit-item__top">
          <strong>{charge.trxn_at ? formatDateTime(charge.trxn_at, "America/Chicago") : "Occurrence time unavailable"}</strong>
          <span>{formatCurrency(charge.amount)}</span>
        </div>
        {location && <div className="toll-audit-item__meta">{location}</div>}
        {timing && <div className="toll-audit-item__meta">{timing}</div>}
        {charge.post_billing_covered_at && <div className="toll-audit-item__meta">Reviewed as covered by billing</div>}
        {renderAssignment(charge)}
      </li>
    );
  }

  const unattributed = detail?.unattributed || {};
  const outstanding = detail?.outstanding || {};
  const discrepancies = detail?.discrepancies || {};
  const postBilling = detail?.post_billing || {};
  const arrivalTiming = detail?.arrival_timing || {};
  const discrepancyGroups = groupTripsByVehicle(discrepancies.trips || []);
  const attributedCharges = detail?.attributed_charges || [];
  const attributedById = new Map(attributedCharges.map((charge) => [charge.toll_charge_id, charge]));
  const attributedByTrip = new Map();
  for (const charge of attributedCharges) {
    const tripId = charge.matched_trip.trip_id;
    const charges = attributedByTrip.get(tripId) || [];
    charges.push(charge);
    attributedByTrip.set(tripId, charges);
  }

  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} />
      <aside className="app-drawer app-drawer--right toll-audit-drawer">
        <div className="app-drawer-header">
          <div>
            <div className="app-drawer-title">Toll Audit Detail</div>
            <div className="app-drawer-subtitle">
              Review outstanding tolls, closed-trip losses, and charges with no trip.
            </div>
          </div>
          <button type="button" className="app-drawer-close" onClick={onClose}>
            x
          </button>
        </div>

        <div className="app-drawer-body toll-audit-drawer-body">
          {error && <div className="metrics-financial-empty" role="alert">{error}</div>}
          {loading ? (
            <div className="metrics-financial-empty">Loading toll detail...</div>
          ) : !detail ? (
            <div className="metrics-financial-empty">No toll detail available.</div>
          ) : (
            <>
              <section className="toll-audit-timing-summary">
                <strong>
                  Billing and trip closeout hold: at least {Number(arrivalTiming.closeout_delay_hours ?? 100)} hours after trip end
                </strong>
                <span>
                  {Number(arrivalTiming.policy_sample_count || 0) > 0
                    ? `Based on the longest observed HCTRA receipt delay plus ${Number(arrivalTiming.buffer_hours ?? 24)} hours of padding, with a 100-hour minimum.`
                    : "Using a 100-hour minimum until HCTRA arrival history is available."}
                  {" "}Each new toll restarts a {Number(arrivalTiming.quiet_hours ?? 48)}-hour quiet period. Billing and closeout also require a successful HCTRA sync after the hold.
                  {Number(arrivalTiming.observed_count || 0) > 0
                    ? ` Latest observed arrival in this period: ${Number(arrivalTiming.max_hours_after_trip_end)} hours after trip end.`
                    : ""}
                </span>
              </section>

              <section className="toll-audit-section toll-audit-section--late">
                <div className="toll-audit-section__header">
                  <div className="toll-audit-section__title">Toll Changes After Billing</div>
                  <div className="toll-audit-section__meta">
                    {formatCurrency(postBilling.total_amount)} across{" "}
                    {Number(postBilling.count ?? 0)} trip
                    {Number(postBilling.count ?? 0) === 1 ? "" : "s"}
                  </div>
                </div>
                <div className="toll-audit-list">
                  {(postBilling.trips || []).map((trip) => (
                    <article key={`post-billing-${trip.trip_id}`} className="toll-audit-item toll-audit-item--late">
                      <div className="toll-audit-item__top">
                        <div>
                          <div className="toll-audit-item__title">{formatTripLabel(trip)}</div>
                          <div className="toll-audit-item__meta">{formatVehicleLabel(trip)}</div>
                        </div>
                        <div className="toll-audit-item__amount">
                          {formatCurrency(
                            Number(trip.post_billing_toll_amount || 0) +
                              Number(trip.post_billing_assignment_amount || 0)
                          )} to review
                        </div>
                      </div>
                      <div className="toll-audit-item__details">
                        <span>{formatBilledStatus(trip.billed_at)}</span>
                        <span>Last toll received: {formatRelativeTime(trip.last_toll_received_at)}</span>
                        {trip.post_billing_toll_count > 0 ? (
                          <span>{trip.post_billing_toll_count} newly received after billing</span>
                        ) : null}
                        {trip.post_billing_assignment_count > 0 ? (
                          <span>{trip.post_billing_assignment_count} existing toll{trip.post_billing_assignment_count === 1 ? " was" : "s were"} assigned after billing</span>
                        ) : null}
                      </div>
                      <div className="toll-audit-item__details toll-audit-item__details--financial">
                        <span>Trip billed {trip.charged_toll_amount == null ? "—" : formatCurrency(trip.charged_toll_amount)}</span>
                        <span>Attributed {formatCurrency(trip.attributed_toll_amount)}</span>
                        {trip.charged_toll_amount != null && (
                          <span className={`toll-audit-badge ${trip.unbilled_toll_amount > 0 ? "toll-audit-badge--loss" : "toll-audit-badge--clear"}`}>
                            {trip.unbilled_toll_amount > 0
                              ? `${formatCurrency(trip.unbilled_toll_amount)} above billed total`
                              : "Attributed total covered"}
                          </span>
                        )}
                      </div>
                      {trip.trip_start && trip.trip_end && (
                        <div className="toll-audit-item__meta">
                          Scheduled trip {formatDateTime(trip.trip_start, "America/Chicago")} to{" "}
                          {formatDateTime(trip.trip_end, "America/Chicago")}
                        </div>
                      )}
                      {trip.post_billing_charges?.length > 0 && (
                        <>
                          <ul className="toll-audit-item__charges">
                            {trip.post_billing_charges.map(({ toll_charge_id }) => attributedById.get(toll_charge_id))
                              .filter(Boolean).map(renderAttributedCharge)}
                          </ul>
                          {onIgnorePostBillingTrip && (
                            <div>
                              <button
                                type="button"
                                className="toll-audit-assign__button"
                                disabled={ignoringPostBillingTripId != null || assigningChargeId != null}
                                onClick={() => onIgnorePostBillingTrip(trip)}
                              >
                                {ignoringPostBillingTripId === trip.trip_id ? "Saving..." : "Ignore · covered by billing"}
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </article>
                  ))}
                  {!postBilling.trips?.length ? (
                    <div className="metrics-financial-empty">No post-billing toll changes to review in this range.</div>
                  ) : null}
                </div>
              </section>

              <section
                className={`toll-audit-section ${
                  focus === "outstanding" ? "is-focused" : ""
                }`}
              >
                <div className="toll-audit-section__header">
                  <div className="toll-audit-section__title">Outstanding Trip Tolls</div>
                  <div className="toll-audit-section__meta">
                    {formatCurrency(outstanding.total_amount)} across{" "}
                    {Number(outstanding.count ?? 0)} trip
                    {Number(outstanding.count ?? 0) === 1 ? "" : "s"}
                  </div>
                </div>

                <div className="toll-audit-list">
                  {(outstanding.trips || []).map((trip) => (
                    <article
                      key={trip.trip_id}
                      className="toll-audit-item"
                    >
                      <div className="toll-audit-item__top">
                        <div>
                          <div className="toll-audit-item__title">
                            {formatTripLabel(trip)}
                          </div>
                          <div className="toll-audit-item__meta">
                            {formatDateTime(trip.trip_start)} - {formatDateTime(trip.trip_end)}
                          </div>
                        </div>
                        <div className="toll-audit-item__amount">
                          {formatCurrency(trip.outstanding_amount)}
                        </div>
                      </div>
                      <div className="toll-audit-item__details">
                        <span>Scheduled end: {formatDateTime(trip.trip_end)}</span>
                        <span>
                          Collection window ends: {formatDateTime(trip.collection_due_at)}
                        </span>
                        <span>Last toll received: {formatRelativeTime(trip.last_toll_received_at)}</span>
                      </div>
                      <div className="toll-audit-item__details toll-audit-item__details--financial">
                        <span>Charged: {trip.charged_toll_amount == null ? "--" : formatCurrency(trip.charged_toll_amount)}</span>
                        <span>Attributed: {formatCurrency(trip.attributed_toll_amount ?? trip.toll_total ?? 0)}</span>
                        <span>Delta: {trip.toll_delta == null ? "--" : formatCurrency(trip.toll_delta)}</span>
                      </div>
                    </article>
                  ))}
                  {!outstanding.trips?.length ? (
                    <div className="metrics-financial-empty">No outstanding toll trips in this range.</div>
                  ) : null}
                </div>
              </section>

              <section
                className={`toll-audit-section ${
                  focus === "discrepancies" ? "is-focused" : ""
                }`}
              >
                <div className="toll-audit-section__header">
                  <div className="toll-audit-section__title">Underbilled Toll Loss</div>
                  <div className="toll-audit-section__meta">
                    {formatCurrency(discrepancies.total_loss)} across{" "}
                    {Number(discrepancies.count ?? 0)} trip
                    {Number(discrepancies.count ?? 0) === 1 ? "" : "s"}
                  </div>
                </div>

                <div className="toll-audit-list">
                  {discrepancyGroups.map((group) => (
                    <section key={group.key} className="toll-audit-group">
                      <div className="toll-audit-group__header">
                        <div className="toll-audit-group__title">{group.vehicle_label}</div>
                        <div className="toll-audit-group__meta">
                          {formatCurrency(group.total_delta)} across {group.trips.length} trip
                          {group.trips.length === 1 ? "" : "s"}
                        </div>
                      </div>
                      {group.trips.map((trip) => (
                        <article key={`discrepancy-${trip.trip_id}`} className="toll-audit-item">
                          <div className="toll-audit-item__top">
                            <div>
                              <div className="toll-audit-item__title">
                                {formatTripLabel(trip)}
                              </div>
                              <div className="toll-audit-item__meta">
                                {formatDateTime(trip.trip_start)} - {formatDateTime(trip.trip_end)}
                              </div>
                            </div>
                            <div className="toll-audit-item__amount">
                              {formatCurrency(trip.loss_amount)} loss
                            </div>
                          </div>
                          <div className="toll-audit-item__details">
                            <span>Vehicle: {formatVehicleLabel(trip)}</span>
                            <span>Status: {formatBilledStatus(trip.billed_at || trip.charged_at)}</span>
                            <span>Last toll received: {formatRelativeTime(trip.last_toll_received_at)}</span>
                          </div>
                          <div className="toll-audit-badges">
                            <span className="toll-audit-badge toll-audit-badge--loss">
                              Delta -{formatCurrency(trip.loss_amount)} underbilled
                            </span>
                            <span
                              className={`toll-audit-badge ${
                                trip.post_billing_toll_count > 0
                                  ? "toll-audit-badge--late"
                                  : "toll-audit-badge--clear"
                              }`}
                            >
                              {!trip.billing_snapshot_available
                                ? "Historical billing - cause not recorded"
                                : trip.post_billing_toll_count > 0
                                ? `${trip.post_billing_toll_count} newly received after billing`
                                : "No new toll receipts after billing"}
                            </span>
                            {trip.billing_snapshot_available ? (
                              <span
                                className={`toll-audit-badge ${
                                  trip.post_billing_assignment_count > 0
                                    ? "toll-audit-badge--late"
                                    : "toll-audit-badge--clear"
                                }`}
                              >
                                {trip.post_billing_assignment_count > 0
                                  ? `${trip.post_billing_assignment_count} assigned after billing`
                                  : "No assignments after billing"}
                              </span>
                            ) : null}
                            <span className="toll-audit-badge toll-audit-badge--audit">
                              {trip.discrepancy_at_billing === true
                                ? "Mismatch existed when billed"
                                : trip.discrepancy_at_billing === false
                                ? "Matched when billed"
                                : "Current billing discrepancy"}
                            </span>
                          </div>
                          <div className="toll-audit-item__details toll-audit-item__details--financial">
                            <span>Charged: {trip.charged_toll_amount == null ? "--" : formatCurrency(trip.charged_toll_amount)}</span>
                            <span>Attributed: {formatCurrency(trip.attributed_toll_amount ?? 0)}</span>
                          </div>
                          <div className="toll-audit-equation">
                            {formatCurrency(trip.attributed_toll_amount ?? 0)} attributed - {formatCurrency(trip.charged_toll_amount ?? 0)} billed = {formatCurrency(trip.loss_amount)} loss
                          </div>
                          {onReconcileTollInvoices && trip.toll_review_status === "billed" &&
                            trip.charged_toll_amount != null && trip.invoice_toll_amount > trip.charged_toll_amount && (
                            <div>
                              <button
                                type="button"
                                className="toll-audit-assign__button"
                                disabled={reconcilingTripId != null}
                                onClick={() => onReconcileTollInvoices(trip)}
                              >
                                {reconcilingTripId === trip.trip_id
                                  ? "Reconciling..."
                                  : `Use saved invoices · ${formatCurrency(trip.invoice_toll_amount)}`}
                              </button>
                            </div>
                          )}
                          {trip.billing_snapshot_available ? (
                            <div className="toll-audit-item__details">
                              <span>At billing: {formatCurrency(trip.attributed_at_billing)} attributed</span>
                              <span>Unresolved candidates at billing: {trip.unresolved_at_billing}</span>
                            </div>
                          ) : null}
                          {trip.post_billing_toll_count > 0 ? (
                            <div className="toll-audit-item__hint">
                              Notice: {trip.post_billing_toll_count} toll{trip.post_billing_toll_count === 1 ? "" : "s"} totaling {formatCurrency(trip.post_billing_toll_amount)} arrived after billing.
                            </div>
                          ) : null}
                          {attributedByTrip.has(trip.trip_id) && (
                            <details>
                              <summary>Review assigned charges</summary>
                              <ul className="toll-audit-item__charges">
                                {attributedByTrip.get(trip.trip_id).map(renderAttributedCharge)}
                              </ul>
                            </details>
                          )}
                        </article>
                      ))}
                    </section>
                  ))}
                  {!discrepancies.trips?.length ? (
                    <div className="metrics-financial-empty">No closed-out trips have underbilled tolls in this range.</div>
                  ) : null}
                </div>
              </section>

              <section
                className={`toll-audit-section ${
                  focus === "unattributed" ? "is-focused" : ""
                }`}
              >
                <div className="toll-audit-section__header">
                  <div className="toll-audit-section__title">Unattributed</div>
                  <div className="toll-audit-section__meta">
                    {formatCurrency(unattributed.total_amount)} across{" "}
                    {Number(unattributed.count ?? 0)} charge
                    {Number(unattributed.count ?? 0) === 1 ? "" : "s"}
                  </div>
                </div>

                <div className="toll-audit-list">
                  {(unattributed.charges || []).map((charge) => (
                    <article
                      key={charge.toll_charge_id}
                      className="toll-audit-item"
                    >
                      <div className="toll-audit-item__top">
                        <div>
                          <div className="toll-audit-item__title">
                            {formatVehicleLabel(charge)}
                          </div>
                          <div className="toll-audit-item__meta">
                            {formatDateTime(charge.trxn_at)}
                            {charge.facility_name ? ` - ${charge.facility_name}` : ""}
                            {charge.plaza_name ? ` - ${charge.plaza_name}` : ""}
                          </div>
                        </div>
                        <div className="toll-audit-item__amount">
                          {formatCurrency(charge.amount)}
                        </div>
                      </div>
                      <div className="toll-audit-item__details">
                        <span>Plate: {charge.license_plate || "--"}</span>
                        <span>Match: {charge.match_status || "unmatched"}</span>
                        <span>Review: {charge.review_status || "pending"}</span>
                      </div>
                      {charge.candidate_trip ? (
                        <div className="toll-audit-item__hint">
                          Candidate trip: {formatTripLabel(charge.candidate_trip)}{" "}
                          ({formatDateTime(charge.candidate_trip.trip_start)} -{" "}
                          {formatDateTime(charge.candidate_trip.trip_end)})
                        </div>
                      ) : null}
                      {renderAssignment(charge)}
                    </article>
                  ))}
                  {!unattributed.charges?.length ? (
                    <div className="metrics-financial-empty">No unattributed toll charges in this range.</div>
                  ) : null}
                </div>
              </section>

              <details className="toll-audit-section toll-audit-section--collapsible">
                <summary>
                  <span className="toll-audit-section__title">Assigned Toll Charges</span>
                  <span className="toll-audit-section__meta">{attributedCharges.length} charges</span>
                </summary>
                <div className="toll-audit-list">
                  {Array.from(attributedByTrip, ([tripId, charges]) => (
                    <details key={tripId} className="toll-audit-item">
                      <summary>
                        {formatTripLabel(charges[0].matched_trip)} · {formatVehicleLabel(charges[0])} · {charges.length} charges
                      </summary>
                      <ul className="toll-audit-item__charges">{charges.map(renderAttributedCharge)}</ul>
                    </details>
                  ))}
                  {!attributedCharges.length && <div className="metrics-financial-empty">No assigned toll charges in this range.</div>}
                </div>
              </details>
            </>
          )}
        </div>
      </aside>
    </>
  );
}
