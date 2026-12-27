// --------------------------------------------------------------------------
// ./src/components/detail-panel/SelectedTripPanel.jsx
// This component displays detailed information about the currently selected trip,
// including trip summary, vehicle telemetry, communication stats, and mileage/ops data.
// It also provides action buttons for editing the trip, sending messages, and opening the trip in Turo.
// -------------------------------------------------------------------------- 

import { useEffect, useMemo, useState } from "react";
import "../../styles/selected-trip.css";
import { getConfiguredReturnLocation } from "../../../shared/returnLocation.mjs";
import { describeVehicleBehavior } from "../../../shared/tripLocationTelemetry.mjs";
import TripSpeedNote from "../TripSpeedNote";
import TelemetrySnapshot from "./TelemetrySnapshot";
import {
  buildBouncieVehicleDetailsUrl,
  buildReplyUrl,
  buildTripUrl,
  deriveReturnEta,
  deriveStatusLabel,
  deriveTripWindow,
  formatDateShort,
  formatDateTime,
  formatMoney,
  formatMoneyPrecise,
  formatOdometer,
  formatRelativeComm,
  getBatteryAlert,
  getBatteryStatusLabel,
  getCommAlert,
  getMileageStats,
  getNextWorkflowStage,
  getRevenuePerDay,
  getTelemetrySourceLabel,
  getTripProgressPercent,
  getTripVehicleLabel,
  getVehicleLocationLinkData,
  getVehicleStatusLabel,
  openUrl,
} from "./detailPanel.utils";

function formatStageLabel(value) {
  return String(value || "")
    .split("_")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function formatStageActionLabel(value) {
  if (value === "check_in") return "Check In";
  return `Advance to ${value ? formatStageLabel(value) : "Next Stage"}`;
}

function formatTollReviewStatus(value, hasTollExposure = false) {
  const normalized = String(value || "").trim().toLowerCase();

  if (!normalized || normalized === "none") {
    return hasTollExposure ? "Needs audit" : "No tolls";
  }
  if (normalized === "pending") return "Pending review";
  if (normalized === "reviewed") return "Reviewed";
  if (normalized === "billed") return "Billed";
  if (normalized === "waived") return "Waived";

  return normalized
    .split("_")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function formatRpm(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "N/A";
  return `${Math.round(num).toLocaleString("en-US")} RPM`;
}

function formatSpeed(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "N/A";
  return `${Math.round(num).toLocaleString("en-US")} mph`;
}

function formatCount(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "0";
  return Math.max(0, Math.round(num)).toLocaleString("en-US");
}

const EXPENSE_STATUS_OPTIONS = [
  { value: "none", label: "No Turo expense claim" },
  { value: "pending", label: "Needs Turo review" },
  { value: "submitted", label: "Submitted in Turo" },
  { value: "resolved", label: "Paid or resolved" },
  { value: "waived", label: "Waived" },
];

const TOLL_REVIEW_OPTIONS = [
  { value: "none", label: "No tolls" },
  { value: "pending", label: "Needs audit" },
  { value: "reviewed", label: "Audited" },
  { value: "billed", label: "Billed in Turo" },
  { value: "waived", label: "Waived" },
];

function toFieldValue(value) {
  return value == null ? "" : String(value);
}

function toNullableNumber(value) {
  if (value === "" || value == null) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function getNowIso() {
  return new Date().toISOString();
}

function getTelemetryPoint(vehicle) {
  const location = vehicle?.telemetry?.location;
  const lat = Number(location?.lat ?? location?.latitude);
  const lon = Number(location?.lon ?? location?.lng ?? location?.longitude);
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

function distanceMiles(from, to) {
  if (!from || !to) return null;
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const dLat = radians(to.lat - from.lat);
  const dLon = radians(to.lon - from.lon);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(from.lat)) *
      Math.cos(radians(to.lat)) *
      Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatDriveEstimate(miles) {
  if (!Number.isFinite(miles)) return "Awaiting GPS";
  const minutes = Math.max(1, Math.round((miles / 50) * 60));
  if (minutes < 60) return `~${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return `~${hours} hr${remainder ? ` ${remainder} min` : ""}`;
}


export default function SelectedTripPanel({
  selectedTrip,
  selectedVehicleInfo,
  vehiclesLoading,
  vehiclesError,
  onEditTrip,
  onAdvanceStage,
  onRestoreTrip,
  stageSaving = false,
  onCloseoutSave,
  closeoutSaving = false,
  closeoutError = "",
  maintenanceSummary,
  maintenanceLoading = false,
  maintenanceError = "",
  trips = [],
  onOpenVehicleMap,
}) {
  const [closeoutForm, setCloseoutForm] = useState({
    amount: "",
    starting_odometer: "",
    ending_odometer: "",
    mileage_verified: false,
    expense_status: "pending",
    extras_collected: "",
    fuel_reimbursement_total: "",
    ticket_reimbursed: "",
    has_tolls: false,
    toll_count: "",
    toll_total: "",
    toll_review_status: "none",
    guest_rating_received: false,
    closed_out: false,
  });
  const [closeoutSavedNotice, setCloseoutSavedNotice] = useState("");
  const [telemetrySnapshotVehicle, setTelemetrySnapshotVehicle] = useState(null);
  const [configuredLocations, setConfiguredLocations] = useState([]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/settings/locations.tracking")
      .then((response) => (response.ok ? response.json() : null))
      .then((json) => {
        const locations = Array.isArray(json?.value?.locations)
          ? json.value.locations
          : [];
        if (!cancelled) setConfiguredLocations(locations);
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const pickup = selectedTrip?.starting_odometer ?? selectedTrip?.start_odometer ?? selectedTrip?.odometer_start;
    const checkout = selectedTrip?.ending_odometer ?? selectedTrip?.end_odometer ?? selectedTrip?.odometer_end;
    setCloseoutForm({
      amount: toFieldValue(selectedTrip?.amount),
      starting_odometer: toFieldValue(pickup),
      ending_odometer: toFieldValue(Number(checkout) < Number(pickup) ? null : checkout),
      mileage_verified: Boolean(selectedTrip?.mileage_verified),
      expense_status: selectedTrip?.expense_status || "pending",
      extras_collected: toFieldValue(selectedTrip?.extras_collected),
      fuel_reimbursement_total: toFieldValue(selectedTrip?.fuel_reimbursement_total),
      ticket_reimbursed: toFieldValue(selectedTrip?.ticket_reimbursed),
      has_tolls: Boolean(selectedTrip?.has_tolls),
      toll_count: toFieldValue(selectedTrip?.toll_count),
      toll_total: toFieldValue(selectedTrip?.toll_total),
      toll_review_status: selectedTrip?.toll_review_status || "none",
      guest_rating_received: Boolean(selectedTrip?.guest_rating_received),
      closed_out: Boolean(selectedTrip?.closed_out),
    });
    setCloseoutSavedNotice("");
  }, [selectedTrip?.id, selectedTrip?.updated_at]);

  const tripUrl = buildTripUrl(selectedTrip);
  const replyUrl = buildReplyUrl(selectedTrip);
  const progressPercent = getTripProgressPercent(selectedTrip);
  const revenuePerDay = getRevenuePerDay(selectedTrip);
  const selectedVehicle =
    selectedVehicleInfo?.vehicle || selectedVehicleInfo || null;

  console.log("SelectedTripPanel resolved vehicle", {
    tripId: selectedTrip?.id,
    reservationId: selectedTrip?.reservation_id,
    workflowStage: selectedTrip?.workflow_stage,
    selectedVehicleInfo,
    selectedVehicle,
    telemetry: selectedVehicle?.telemetry,
  });
  const selectedVehicleCommAlert = getCommAlert(selectedVehicle);
  const locationDiagnostics = selectedVehicle?.telemetry?.location_diagnostics;
  const telemetryStatusLabel = locationDiagnostics?.locationIssue === 'dimo_location_signal_stale'
    ? 'DIMO GPS signal is stale'
    : selectedVehicleCommAlert?.label || `${getTelemetrySourceLabel(selectedVehicle)} reporting`;
  const selectedVehicleBatteryAlert = getBatteryAlert(selectedVehicle);
  const mileageStats = getMileageStats(selectedTrip, selectedVehicle);
  const vehicleLabel = getTripVehicleLabel(selectedTrip, selectedVehicleInfo);
  const nextStage = getNextWorkflowStage(selectedTrip);
  const isCanceledTrip =
    String(selectedTrip?.workflow_stage || "").toLowerCase() === "canceled" ||
    String(selectedTrip?.status || "").toLowerCase() === "canceled";

  const tollTotal = Number(selectedTrip?.toll_total ?? 0);
  const tollCount = Number(selectedTrip?.toll_count ?? 0);
  const tollStatus = String(selectedTrip?.toll_review_status || "none").toLowerCase();
  const fuelReimbursement = Number(selectedTrip?.fuel_reimbursement_total ?? 0);
  const ticketReimbursement = Number(selectedTrip?.ticket_reimbursed ?? 0);
  const tripEndMs = selectedTrip?.trip_end
    ? new Date(selectedTrip.trip_end).getTime()
    : NaN;
  const tripHasEnded = Number.isFinite(tripEndMs) && tripEndMs <= Date.now();
  const minutesLate = tripHasEnded
    ? Math.max(0, Math.floor((Date.now() - tripEndMs) / 60000))
    : 0;
  const canReportLateReturn =
    minutesLate >= 30 && Boolean(selectedTrip?.reservation_id);
  const lateReturnUrl = selectedTrip?.reservation_id
    ? `https://turo.com/us/en/report-issue/${encodeURIComponent(selectedTrip.reservation_id)}/select-issue`
    : "";
  const workflowStage = String(selectedTrip?.workflow_stage || "").toLowerCase();
  const isOverdue =
    tripHasEnded &&
    workflowStage === "in_progress" &&
    !selectedTrip?.returned_at &&
    !selectedTrip?.closed_out &&
    !isCanceledTrip;
  const telemetryPoint = getTelemetryPoint(selectedVehicle);
  const configuredReturn = getConfiguredReturnLocation(
    selectedTrip,
    configuredLocations
  );
  const bookedReturnLabel =
    selectedTrip.return_location ||
    selectedTrip.pickup_location ||
    configuredReturn?.label ||
    configuredReturn?.name ||
    "Return location unavailable";
  const returnPoint = configuredReturn
    ? {
        lat: Number(configuredReturn.latitude ?? configuredReturn.lat),
        lon: Number(
          configuredReturn.longitude ?? configuredReturn.lon ?? configuredReturn.lng
        ),
      }
    : null;
  const hasReturnPoint =
    Number.isFinite(returnPoint?.lat) && Number.isFinite(returnPoint?.lon);
  const milesToReturn = hasReturnPoint
    ? distanceMiles(telemetryPoint, returnPoint)
    : null;
  const mileageOver =
    mileageStats.allowed != null && mileageStats.used != null
      ? Math.max(0, mileageStats.used - mileageStats.allowed)
      : null;
  const vehicleBehavior = describeVehicleBehavior(selectedVehicle?.telemetry);
  const directionsUrl = telemetryPoint && hasReturnPoint
    ? `https://www.google.com/maps/dir/?api=1&origin=${telemetryPoint.lat},${telemetryPoint.lon}&destination=${returnPoint.lat},${returnPoint.lon}`
    : "";
  const mapUrl = telemetryPoint
    ? `https://www.openstreetmap.org/export/embed.html?bbox=${telemetryPoint.lon - 0.08}%2C${telemetryPoint.lat - 0.06}%2C${telemetryPoint.lon + 0.08}%2C${telemetryPoint.lat + 0.06}&layer=mapnik&marker=${telemetryPoint.lat}%2C${telemetryPoint.lon}`
    : "";
  const closeoutStages = new Set(["check_in", "awaiting_expenses", "complete"]);
  const isCloseoutStage = closeoutStages.has(selectedTrip?.workflow_stage);
  const hasTollExposure =
    Boolean(selectedTrip?.has_tolls) || tollCount > 0 || tollTotal > 0;
  const hasOpenTolls =
    hasTollExposure && !["billed", "waived"].includes(tollStatus);
  const showTollFields = hasTollExposure || isCloseoutStage || tripHasEnded;

  const showFuelFields =
    selectedTrip?.workflow_stage === "awaiting_expenses" ||
    selectedTrip?.workflow_stage === "check_in" ||
    selectedTrip?.workflow_stage === "complete";

  const tripTitle = `${vehicleLabel} • Trip #${
    selectedTrip.reservation_id || selectedTrip.id
  }`;

  const canShowCloseoutOps =
    isCanceledTrip || tripHasEnded || isCloseoutStage || Boolean(selectedTrip?.closed_out);
  const returnLateMinutes = Number(selectedTrip?.return_late_minutes);
  const hasRecordedReturn = Boolean(selectedTrip?.returned_at);
  const returnTimingLabel = hasRecordedReturn
    ? Number.isFinite(returnLateMinutes) && returnLateMinutes > 0
      ? `${Math.floor(returnLateMinutes / 60) > 0 ? `${Math.floor(returnLateMinutes / 60)}h ` : ""}${returnLateMinutes % 60}m late`
      : "On time"
    : "";

  const closeoutChecks = useMemo(() => {
    if (isCanceledTrip) {
      return [
        {
          key: "closed",
          label: "Cancellation payout reviewed and trip dismissed",
          done: Boolean(closeoutForm.closed_out),
        },
      ];
    }

    const expenseStatus = String(closeoutForm.expense_status || "").toLowerCase();
    const tollReview = String(closeoutForm.toll_review_status || "").toLowerCase();
    const tollTotalValue = Number(closeoutForm.toll_total || 0);
    const tollCountValue = Number(closeoutForm.toll_count || 0);
    const hasTollsValue =
      Boolean(closeoutForm.has_tolls) || tollTotalValue > 0 || tollCountValue > 0;

    return [
      {
        key: "trip_mileage",
        label: "Verify trip start and end mileage",
        done: Boolean(closeoutForm.mileage_verified),
      },
      {
        key: "expenses",
        label: "Turo expenses reconciled",
        done: ["none", "submitted", "resolved", "waived"].includes(expenseStatus),
      },
      {
        key: "tolls",
        label: "Tolls audited for Turo",
        done:
          !hasTollsValue ||
          ["billed", "waived", "none"].includes(tollReview),
      },
      {
        key: "closed",
        label: "Closeout flag set",
        done: Boolean(closeoutForm.closed_out),
      },
    ];
  }, [closeoutForm, isCanceledTrip]);

  const closeoutRemaining = closeoutChecks.filter((item) => !item.done).length;
  const closeoutBlockers = closeoutChecks.filter(
    (item) => item.key !== "closed" && !item.done
  );

  function updateCloseoutField(key, value) {
    setCloseoutSavedNotice("");
    setCloseoutForm((prev) => {
      const next = {
        ...prev,
        [key]: value,
      };

      if (key === "has_tolls" && !value) {
        next.toll_count = "";
        next.toll_total = "";
        next.toll_review_status = "none";
      }

      if ((key === "toll_count" || key === "toll_total") && Number(value) > 0) {
        next.has_tolls = true;
        if (!next.toll_review_status || next.toll_review_status === "none") {
          next.toll_review_status = "pending";
        }
      }

      if (key === "toll_review_status" && value !== "none") {
        next.has_tolls = true;
        if (!next.toll_count || Number(next.toll_count) < 1) {
          next.toll_count = "1";
        }
      }

      return next;
    });
  }

  function buildCloseoutPayload(overrides = {}) {
    const merged = {
      ...closeoutForm,
      ...overrides,
    };
    const hasTollsPayload =
      Boolean(merged.has_tolls) ||
      Number(merged.toll_count || 0) > 0 ||
      Number(merged.toll_total || 0) > 0;
    const closedOut = Boolean(merged.closed_out);

    return {
      ...(isCanceledTrip ? { amount: toNullableNumber(merged.amount) ?? 0 } : {}),
      starting_odometer: toNullableNumber(merged.starting_odometer),
      ending_odometer: toNullableNumber(merged.ending_odometer),
      mileage_verified: Boolean(merged.mileage_verified),
      expense_status: merged.expense_status || "pending",
      extras_collected: toNullableNumber(merged.extras_collected),
      fuel_reimbursement_total: toNullableNumber(merged.fuel_reimbursement_total),
      ticket_reimbursed: toNullableNumber(merged.ticket_reimbursed),
      has_tolls: hasTollsPayload,
      toll_count: hasTollsPayload ? toNullableNumber(merged.toll_count) ?? 0 : 0,
      toll_total: hasTollsPayload ? toNullableNumber(merged.toll_total) ?? 0 : 0,
      toll_review_status: hasTollsPayload
        ? merged.toll_review_status || "pending"
        : "none",
      guest_rating_received: Boolean(merged.guest_rating_received),
      closed_out: closedOut,
      closed_out_at: closedOut ? selectedTrip?.closed_out_at || getNowIso() : null,
      needs_review: false,
    };
  }

  async function saveCloseout(overrides = {}) {
    if (!onCloseoutSave) return;
    const optimisticForm = {
      ...closeoutForm,
      ...overrides,
    };
    const optimisticPayload = buildCloseoutPayload(overrides);
    if (!isCanceledTrip && optimisticPayload.ending_odometer != null &&
        optimisticPayload.ending_odometer < optimisticPayload.starting_odometer) return;

    const savedTrip = await onCloseoutSave(
      selectedTrip,
      optimisticPayload
    );

    if (savedTrip) {
      setCloseoutForm({
        amount: toFieldValue(savedTrip.amount ?? optimisticForm.amount),
        starting_odometer: toFieldValue(
          savedTrip.starting_odometer ?? optimisticForm.starting_odometer
        ),
        ending_odometer: toFieldValue(
          savedTrip.ending_odometer ?? optimisticForm.ending_odometer
        ),
        expense_status:
          savedTrip.expense_status || optimisticForm.expense_status || "pending",
        extras_collected: toFieldValue(
          savedTrip.extras_collected ?? optimisticForm.extras_collected
        ),
        fuel_reimbursement_total: toFieldValue(
          savedTrip.fuel_reimbursement_total ??
            optimisticForm.fuel_reimbursement_total
        ),
        ticket_reimbursed: toFieldValue(
          savedTrip.ticket_reimbursed ?? optimisticForm.ticket_reimbursed
        ),
        has_tolls: Boolean(savedTrip.has_tolls ?? optimisticPayload.has_tolls),
        toll_count: toFieldValue(savedTrip.toll_count ?? optimisticPayload.toll_count),
        toll_total: toFieldValue(savedTrip.toll_total ?? optimisticPayload.toll_total),
        toll_review_status:
          savedTrip.toll_review_status ||
          optimisticPayload.toll_review_status ||
          "none",
        guest_rating_received: Boolean(
          savedTrip.guest_rating_received ?? optimisticPayload.guest_rating_received
        ),
        mileage_verified: Boolean(
          savedTrip.mileage_verified ?? optimisticForm.mileage_verified
        ),
        closed_out: Boolean(savedTrip.closed_out ?? optimisticPayload.closed_out),
      });
      setCloseoutSavedNotice("Saved to trip record");
    }
  }

  // Determine trip assignment status for the selected vehicle
  const getVehicleAssignment = () => {
    if (!selectedVehicle || !trips.length) return null;

    const vehicleId = selectedVehicle.id;
    const now = new Date();

    // Find active trips for this vehicle
    const activeTrips = trips.filter(trip => {
      if (trip.vehicle_id !== vehicleId) return false;
      // Check if trip is active (not completed, canceled, etc.)
      const stage = trip.workflow_stage?.toLowerCase();
      const status = trip.status?.toLowerCase();
      return !(
        stage === 'completed' ||
        stage === 'canceled' ||
        status === 'completed' ||
        status === 'canceled' ||
        trip.closed_out
      );
    });

    if (activeTrips.length === 0) return { status: 'idle' };

    // If current selected trip is active for this vehicle, show it
    const currentTrip = activeTrips.find(t => t.id === selectedTrip.id);
    if (currentTrip) {
      return { status: 'current', trip: currentTrip };
    }

    // Find the next upcoming trip
    const upcomingTrips = activeTrips
      .filter(t => new Date(t.start_date) > now)
      .sort((a, b) => new Date(a.start_date) - new Date(b.start_date));

    if (upcomingTrips.length > 0) {
      return { status: 'next', trip: upcomingTrips[0] };
    }

    // If there are active trips but none upcoming, show the earliest active one
    const sortedActive = activeTrips.sort((a, b) => new Date(a.start_date) - new Date(b.start_date));
    return { status: 'current', trip: sortedActive[0] };
  };

  const vehicleAssignment = getVehicleAssignment();

function renderLocationLink(vehicle) {
  const { label, url, title, clickable } = getVehicleLocationLinkData(vehicle);

  if (
    label &&
    label !== "—" &&
    typeof onOpenVehicleMap === "function" &&
    vehicle?.id != null
  ) {
    return (
      <button
        type="button"
        className="detail-inline-link detail-inline-button"
        title="Open in Fleet Map"
        onClick={(event) => {
          event.stopPropagation();
          onOpenVehicleMap(vehicle.id);
        }}
      >
        {label}
      </button>
    );
  }

  if (!clickable) {
    return <span>{label}</span>;
  }

  return (
    <a
      className="detail-inline-link"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      onClick={(event) => event.stopPropagation()}
    >
      {label}
    </a>
  );
}

  return (
    <aside className="panel detail-panel">
      <div className="panel-header detail-panel-header">
        <div className="detail-panel-header-main">
          <h2>Selected Trip Intelligence</h2>

          <div className="detail-panel-title-row">
            {tripUrl ? (
              <button
                type="button"
                className="detail-link-button"
                onClick={() => openUrl(tripUrl)}
              >
                {tripTitle}
              </button>
            ) : (
              <span className="detail-panel-title-text">{tripTitle}</span>
            )}
          </div>

          <div className="detail-panel-meta">
            <span>{selectedTrip.guest_name || "Unknown guest"}</span>
            <span>•</span>
            <span>{deriveStatusLabel(selectedTrip)}</span>
            <span>•</span>
            <span>{formatMoney(selectedTrip.amount)}</span>
          </div>
        </div>
      </div>

      <div className="detail-actions detail-actions--sticky">
        <button
          type="button"
          className="detail-action-button detail-action-button--edit"
          onClick={() => onEditTrip?.(selectedTrip)}
        >
          Edit trip
        </button>

        <button
          type="button"
          className="detail-action-button"
          onClick={() => openUrl(replyUrl)}
          disabled={!replyUrl}
        >
          Send message
        </button>

        <button
          type="button"
          className="detail-action-button secondary"
          onClick={() => openUrl(tripUrl)}
          disabled={!tripUrl}
        >
          Open in Turo
        </button>

        <button
          type="button"
          className="detail-action-button"
          disabled={!nextStage || stageSaving || (nextStage === "complete" && !isCanceledTrip && selectedTrip.toll_collection_ready === false)}
          onClick={() => onAdvanceStage?.(selectedTrip, nextStage)}
        >
          {stageSaving
            ? "Advancing…"
            : formatStageActionLabel(nextStage)}
        </button>

        {isCanceledTrip ? (
          <button
            type="button"
            className="detail-action-button detail-action-button--restore"
            disabled={stageSaving}
            onClick={() => {
              const confirmed = window.confirm(
                `Restore trip #${selectedTrip.reservation_id || selectedTrip.id}? Its original booking schedule and mileage allowance will be recovered from the stored booking message.`
              );
              if (!confirmed) return;
              onRestoreTrip?.(selectedTrip);
            }}
          >
            {stageSaving ? "Restoring..." : "Restore canceled trip"}
          </button>
        ) : (
          <button
            type="button"
            className="detail-action-button secondary"
            disabled={stageSaving}
            onClick={() => {
              const confirmed = window.confirm(
                "Cancel this trip in Denmark? This will set start and end to today, set mileage to 0, and keep the recorded earnings."
              );
              if (!confirmed) return;
              onAdvanceStage?.(selectedTrip, "canceled", true);
            }}
          >
            {stageSaving ? "Saving..." : "Cancel trip"}
          </button>
        )}
      </div>

      <div className="detail-body">
        {isOverdue ? (
          <section className="detail-overdue-triage" aria-label="Overdue vehicle triage">
            <div className="detail-overdue-heading">
              <div>
                <div className="detail-overdue-kicker">Overdue vehicle triage</div>
                <div className="detail-overdue-title">Vehicle has not been returned</div>
              </div>
              <strong>{deriveReturnEta(selectedTrip)}</strong>
            </div>

            <div className="detail-return-breadcrumb" aria-label="Distance to required return location">
              <div className="detail-return-breadcrumb__point">
                <span>Now</span>
                <strong>{vehicleBehavior}</strong>
              </div>
              <div className="detail-return-breadcrumb__travel">
                <span aria-hidden="true">&#8594;</span>
                <strong>
                  {Number.isFinite(milesToReturn)
                    ? `${milesToReturn < 10 ? milesToReturn.toFixed(1) : Math.round(milesToReturn)} mi · ${formatDriveEstimate(milesToReturn)}`
                    : "Return coordinates unavailable"}
                </strong>
                <span aria-hidden="true">&#8594;</span>
              </div>
              <div className="detail-return-breadcrumb__point detail-return-breadcrumb__point--return">
                <span>Required return</span>
                <strong>{bookedReturnLabel}</strong>
              </div>
            </div>

            <div className="detail-overdue-facts">
              <div><span>Current behavior</span><strong>{vehicleBehavior}</strong></div>
              <div><span>Current location</span><strong>{selectedVehicle ? renderLocationLink(selectedVehicle) : "Awaiting telemetry"}</strong></div>
              <div><span>Required return</span><strong>{bookedReturnLabel}</strong></div>
              <div><span>Distance to return</span><strong>{Number.isFinite(milesToReturn) ? `${milesToReturn < 10 ? milesToReturn.toFixed(1) : Math.round(milesToReturn)} mi straight-line / ${formatDriveEstimate(milesToReturn)} estimated drive` : "Return location needs configured coordinates"}</strong></div>
              <div><span>Mileage position</span><strong>{mileageOver == null ? "Awaiting odometer" : mileageOver > 0 ? `${Math.round(mileageOver).toLocaleString("en-US")} mi over allowance` : `${Math.round(mileageStats.remaining || 0).toLocaleString("en-US")} mi remaining`}</strong></div>
              <div><span>Last GPS update</span><strong>{selectedVehicle ? formatRelativeComm(selectedVehicle?.telemetry?.timestamps?.location_last_updated) : "Awaiting telemetry"}</strong></div>
              <div><span>Telemetry status</span><strong>{telemetryStatusLabel}</strong></div>
            </div>

            {mapUrl ? (
              <iframe className="detail-overdue-map" src={mapUrl} title={`Current location of ${vehicleLabel}`} loading="lazy" />
            ) : null}

            <div className="detail-overdue-actions">
              <button type="button" className="detail-action-button" onClick={() => onOpenVehicleMap?.(selectedVehicle?.id)} disabled={!selectedVehicle?.id}>Open Fleet Map</button>
              <button type="button" className="detail-action-button secondary" onClick={() => openUrl(directionsUrl)} disabled={!directionsUrl}>Directions to return</button>
              <button
                type="button"
                className={`detail-action-button detail-late-return-button ${
                  canReportLateReturn ? "detail-late-return-button--active" : ""
                }`}
                onClick={() => openUrl(lateReturnUrl)}
                disabled={!canReportLateReturn}
                title={
                  canReportLateReturn
                    ? `Open Turo late-return report for trip #${selectedTrip.reservation_id}`
                    : selectedTrip?.reservation_id
                    ? `Available in ${Math.max(0, 30 - minutesLate)} minutes`
                    : "Reservation number unavailable"
                }
              >
                {canReportLateReturn
                  ? "Report late return"
                  : `Report late return · ${Math.max(0, 30 - minutesLate)}m`}
              </button>
            </div>
          </section>
        ) : null}

        {canShowCloseoutOps && !isOverdue ? (
          <div className="detail-closeout-panel">
            <div className="detail-closeout-head">
              <div>
                <div className="detail-label">Turo reconciliation</div>
                <div className="detail-closeout-title">
                  {isCanceledTrip
                    ? `Cancellation value: ${formatMoney(closeoutForm.amount || 0)}`
                    : closeoutRemaining
                    ? `${closeoutRemaining} item${closeoutRemaining === 1 ? "" : "s"} left`
                    : selectedTrip.toll_collection_ready === false ? "Waiting for HCTRA tolls" : "Ready to close"}
                </div>
                {!isCanceledTrip && selectedTrip.toll_collection_ready === false ? (
                  <div className="detail-closeout-copy" role="status">
                    {selectedTrip.toll_collection_hold_reason}.
                    {selectedTrip.toll_collection_due_at ? ` Earliest billing: ${formatDateTime(selectedTrip.toll_collection_due_at)}.` : ""}
                    {" "}New tolls restart a 48-hour quiet period; a successful HCTRA sync must confirm the window has passed.
                  </div>
                ) : null}
                <div className="detail-closeout-copy">
                  {isCanceledTrip ? (
                    <>
                      Confirm this is the final payout from Turo, then close the
                      canceled trip to remove it from the console.
                    </>
                  ) : hasRecordedReturn ? (
                    <>
                      Returned {formatDateTime(selectedTrip.returned_at)} at {selectedTrip.return_detected_location || "the required return location"} ({returnTimingLabel}).
                    </>
                  ) : (
                    <>
                      Audit HCTRA tolls, send tolls and incidentals through Turo,
                      then transcribe the result here.
                    </>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="detail-action-button detail-action-button--edit"
                disabled={
                  closeoutSaving ||
                  Boolean(closeoutForm.closed_out) ||
                  closeoutBlockers.length > 0 ||
                  (!isCanceledTrip && selectedTrip.toll_collection_ready === false)
                }
                onClick={() => saveCloseout({ closed_out: true })}
              >
                {closeoutSaving
                  ? "Saving..."
                  : closeoutForm.closed_out
                  ? "Closed out"
                  : isCanceledTrip
                  ? "Close canceled trip"
                  : "Close out trip"}
              </button>
            </div>

            <div className="detail-closeout-checks">
              {closeoutChecks.map((item) => (
                <div
                  key={item.key}
                  className={`detail-closeout-check ${
                    item.done ? "detail-closeout-check--done" : ""
                  }`}
                >
                  <span>{item.done ? "Done" : "Open"}</span>
                  <strong>{item.label}</strong>
                </div>
              ))}
            </div>

            {isCanceledTrip ? (
              <div className="detail-closeout-grid">
                <label className="detail-closeout-field">
                  <span>Final cancellation revenue</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={closeoutForm.amount}
                    onChange={(event) =>
                      updateCloseoutField("amount", event.target.value)
                    }
                  />
                </label>
                <div className="detail-closeout-field">
                  <span>Recorded mileage</span>
                  <strong>0 miles</strong>
                </div>
              </div>
            ) : null}

            {!isCanceledTrip ? (
              <>
            <div className="detail-closeout-grid">
              <label className="detail-closeout-field">
                <span>Starting odometer</span>
                <input
                  type="number"
                  value={closeoutForm.starting_odometer}
                  onChange={(event) =>
                    updateCloseoutField("starting_odometer", event.target.value)
                  }
                />
              </label>

              <label className="detail-closeout-field">
                <span>Ending odometer</span>
                <input
                  type="number"
                  min={Number(closeoutForm.starting_odometer) || 0}
                  value={closeoutForm.ending_odometer}
                  onChange={(event) =>
                    updateCloseoutField("ending_odometer", event.target.value)
                  }
                />
                {closeoutForm.ending_odometer !== "" && Number(closeoutForm.ending_odometer) < Number(closeoutForm.starting_odometer) && (
                  <small role="alert">Ending mileage must be at least the starting mileage.</small>
                )}
                {closeoutForm.ending_odometer === "" && selectedTrip.workflow_stage === "check_in" &&
                  Number(selectedTrip.estimated_current_odometer) > Number(closeoutForm.starting_odometer) && (
                    <small>GPS estimate: {Number(selectedTrip.estimated_current_odometer).toLocaleString("en-US")} mi</small>
                  )}
              </label>

              <label className="detail-closeout-field">
                <span>Turo expense status</span>
                <select
                  value={closeoutForm.expense_status}
                  onChange={(event) =>
                    updateCloseoutField("expense_status", event.target.value)
                  }
                >
                  {EXPENSE_STATUS_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="detail-closeout-field">
                <span>Expenses / claims</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={closeoutForm.extras_collected}
                  onChange={(event) =>
                    updateCloseoutField("extras_collected", event.target.value)
                  }
                  placeholder="0.00"
                />
              </label>

              <label className="detail-closeout-field">
                <span>Fuel reimbursement</span>
                <input
                  type="number"
                  step="0.01"
                  value={closeoutForm.fuel_reimbursement_total}
                  onChange={(event) =>
                    updateCloseoutField("fuel_reimbursement_total", event.target.value)
                  }
                />
              </label>

              <label className="detail-closeout-field">
                <span>Tickets</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={closeoutForm.ticket_reimbursed}
                  onChange={(event) =>
                    updateCloseoutField("ticket_reimbursed", event.target.value)
                  }
                />
              </label>

              <label className="detail-closeout-field detail-closeout-checkfield">
                <span>Has tolls</span>
                <input
                  type="checkbox"
                  checked={closeoutForm.has_tolls}
                  onChange={(event) =>
                    updateCloseoutField("has_tolls", event.target.checked)
                  }
                />
              </label>

              <label className="detail-closeout-field">
                <span>Toll count</span>
                <input
                  type="number"
                  min="0"
                  value={closeoutForm.toll_count}
                  onChange={(event) =>
                    updateCloseoutField("toll_count", event.target.value)
                  }
                  disabled={!closeoutForm.has_tolls}
                />
              </label>

              <label className="detail-closeout-field">
                <span>Toll total</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={closeoutForm.toll_total}
                  onChange={(event) =>
                    updateCloseoutField("toll_total", event.target.value)
                  }
                  disabled={!closeoutForm.has_tolls}
                />
              </label>

              <label className="detail-closeout-field">
                <span>Turo toll status</span>
                <select
                  value={closeoutForm.toll_review_status}
                  onChange={(event) =>
                    updateCloseoutField("toll_review_status", event.target.value)
                  }
                  disabled={!closeoutForm.has_tolls}
                >
                  {TOLL_REVIEW_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value} disabled={option.value === "billed" && closeoutForm.toll_review_status !== "billed" && !isCanceledTrip && selectedTrip.toll_collection_ready === false}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="detail-closeout-field detail-closeout-checkfield">
                <span>Admin verified start and end mileage</span>
                <input
                  type="checkbox"
                  checked={closeoutForm.mileage_verified}
                  onChange={(event) =>
                    updateCloseoutField("mileage_verified", event.target.checked)
                  }
                />
              </label>

              <label className="detail-closeout-field detail-closeout-checkfield">
                <span>Guest left a rating (optional)</span>
                <input
                  type="checkbox"
                  checked={closeoutForm.guest_rating_received}
                  onChange={(event) =>
                    updateCloseoutField("guest_rating_received", event.target.checked)
                  }
                />
              </label>
            </div>

            <div className="detail-closeout-actions">
              <button
                type="button"
                className="detail-action-button secondary"
                disabled={closeoutSaving}
                onClick={() => saveCloseout({ expense_status: "resolved" })}
              >
                Expenses reconciled
              </button>
              <button
                type="button"
                className="detail-action-button secondary"
                disabled={closeoutSaving}
                onClick={() =>
                  saveCloseout({
                    has_tolls: false,
                    toll_count: "",
                    toll_total: "",
                    toll_review_status: "none",
                  })
                }
              >
                No tolls to bill
              </button>
              <button
                type="button"
                className="detail-action-button"
                disabled={closeoutSaving}
                onClick={() => saveCloseout()}
              >
                {closeoutSaving ? "Saving..." : "Save reconciliation"}
              </button>
            </div>
              </>
            ) : null}

            {closeoutError ? (
              <div className="detail-closeout-error">{closeoutError}</div>
            ) : null}
            {closeoutSavedNotice ? (
              <div className="detail-closeout-saved">{closeoutSavedNotice}</div>
            ) : null}
          </div>
        ) : null}

        <div className="detail-progress-card">
          <div className="detail-progress-head">
            <div className="detail-label">Trip progress</div>
            <div className="detail-value">{Math.round(progressPercent)}%</div>
          </div>

          <div className="detail-progress-bar">
            <div
              className="detail-progress-fill"
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          <div className="detail-progress-sub">{deriveTripWindow(selectedTrip)}</div>
        </div>

        {vehiclesError ? (
          <div className="detail-card">
            <div className="detail-label">Telemetry</div>
            <div className="detail-value">{vehiclesError}</div>
          </div>
        ) : null}

        <div className="detail-grid">
          <div className="detail-card detail-card--section">
            <div className="detail-label">Trip Summary</div>

            <div className="detail-value">{selectedTrip.guest_name || "—"}</div>
            <div className="detail-subvalue">Guest</div>

            <hr className="detail-divider" />

            <div className="detail-row">
              <span>Vehicle</span>
              <strong>{vehicleLabel}</strong>
            </div>

            <div className="detail-row">
              <span>Status</span>
              <strong>{deriveStatusLabel(selectedTrip)}</strong>
            </div>

            <div className="detail-row">
              <span>Revenue</span>
              <strong>{formatMoney(selectedTrip.amount)}</strong>
            </div>

            <div className="detail-row">
              <span>/ Day</span>
              <strong>
                {revenuePerDay != null ? formatMoneyPrecise(revenuePerDay) : "—"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Return ETA</span>
              <strong>{deriveReturnEta(selectedTrip)}</strong>
            </div>

            {showTollFields ? (
              <>
                <div className="detail-row">
                  <span>Tolls</span>
                  <strong>
                    {hasTollExposure ? formatMoney(tollTotal) : "No tolls recorded"}
                  </strong>
                </div>

                <div className="detail-row">
                  <span>Toll status</span>
                  <strong>
                    {hasTollExposure
                      ? `${tollCount} toll${tollCount === 1 ? "" : "s"} • ${formatTollReviewStatus(
                          selectedTrip?.toll_review_status,
                          hasTollExposure
                        )}`
                      : "No tolls"}
                  </strong>
                </div>

                <div className="detail-row">
                  <span>Open tolls</span>
                  <strong>{hasOpenTolls ? "Yes - needs billing/review" : "No"}</strong>
                </div>
              </>
            ) : null}

            {showFuelFields ? (
              <>
                <div className="detail-row">
                  <span>Fuel reimbursement</span>
                  <strong>{fuelReimbursement > 0 ? formatMoney(fuelReimbursement) : "—"}</strong>
                </div>

                <div className="detail-row">
                  <span>Tickets</span>
                  <strong>{ticketReimbursement > 0 ? formatMoney(ticketReimbursement) : "—"}</strong>
                </div>
              </>
            ) : null}
          </div>

          <div className="detail-card detail-card--section detail-card--telemetry"
            role="button" tabIndex={0} aria-haspopup="dialog" aria-label="Open vehicle telemetry snapshot"
            onClick={event => {
              if (!event.target.closest("a, button") && selectedVehicle) setTelemetrySnapshotVehicle(selectedVehicle);
            }}
            onKeyDown={event => {
              if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                if (selectedVehicle) setTelemetrySnapshotVehicle(selectedVehicle);
              }
            }}>
            <div className="detail-label">Vehicle & Telemetry · View snapshot</div>
            <TripSpeedNote trip={selectedTrip} violationsOnly />

            <div className="detail-row">
              <span>Vehicle status</span>
              <strong>
                {selectedVehicle
                  ? getVehicleStatusLabel(selectedVehicle)
                  : vehiclesLoading
                  ? "Loading telemetry…"
                  : "Awaiting telemetry"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Telemetry source</span>
              <strong>
                {selectedVehicle
                  ? getTelemetrySourceLabel(selectedVehicle)
                  : vehiclesLoading
                  ? "Loading telemetry…"
                  : "Awaiting telemetry"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Current location</span>
              <strong>
                {selectedVehicle
                  ? renderLocationLink(selectedVehicle)
                  : vehiclesLoading
                  ? "Loading telemetry…"
                  : "Awaiting telemetry"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Last GPS communication</span>
              <strong>
                {selectedVehicle
                  ? formatRelativeComm(selectedVehicle?.telemetry?.last_comm)
                  : vehiclesLoading
                  ? "Loading telemetry…"
                  : "Awaiting telemetry"}
              </strong>
            </div>

            {selectedVehicleCommAlert ? (
              <div className={`fleet-inline-alert ${selectedVehicleCommAlert.level}`}>
                {selectedVehicleCommAlert.label}
              </div>
            ) : null}

            <div className="detail-row">
              <span>Battery status</span>
              <strong>
                {selectedVehicle
                  ? getBatteryStatusLabel(selectedVehicle)
                  : vehiclesLoading
                  ? "Loading telemetry…"
                  : "Awaiting telemetry"}
              </strong>
            </div>

            {selectedVehicleBatteryAlert ? (
              <div className={`fleet-inline-alert ${selectedVehicleBatteryAlert.level}`}>
                <span className="fleet-inline-alert-icon">
                  {selectedVehicleBatteryAlert.icon}
                </span>
                {selectedVehicleBatteryAlert.detail}
              </div>
            ) : null}

            <div className="detail-row">
              <span>Speed</span>
              <strong>
                {selectedVehicle?.telemetry?.speed != null
                  ? `${Math.round(Number(selectedVehicle.telemetry.speed))} mph`
                  : "—"}
              </strong>
            </div>

            <hr className="detail-divider" />

            <div className="detail-row">
              <span>Assignment status</span>
              <strong>
                {vehicleAssignment ? (
                  vehicleAssignment.status === 'idle' ? (
                    'Idle'
                  ) : vehicleAssignment.status === 'current' ? (
                    `Current: Trip #${vehicleAssignment.trip.reservation_id || vehicleAssignment.trip.id}`
                  ) : (
                    `Next: Trip #${vehicleAssignment.trip.reservation_id || vehicleAssignment.trip.id} (${formatDateShort(vehicleAssignment.trip.start_date)})`
                  )
                ) : (
                  '—'
                )}
              </strong>
            </div>
          </div>

          <div className="detail-card detail-card--section">
            <div className="detail-label">Communication</div>

            <div className="detail-row">
              <span>Messages</span>
              <strong>{selectedTrip.message_count ?? 0}</strong>
            </div>

            <div className="detail-row">
              <span>Unread</span>
              <strong>{selectedTrip.unread_messages ?? 0}</strong>
            </div>

            <div className="detail-row">
              <span>Last activity</span>
              <strong>{formatDateTime(selectedTrip.last_message_at)}</strong>
            </div>
          </div>

                    <div className="detail-card detail-card--section">
            <div className="detail-label">Mileage & Ops</div>

            <div className="detail-row">
              <span>
                {mileageStats.currentIsEstimated
                  ? "Estimated current odometer"
                  : "Current odometer"}
              </span>
              <strong>
                {mileageStats.current != null ? formatOdometer(mileageStats.current) : "—"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Starting odometer</span>
              <strong>
                {mileageStats.starting != null ? formatOdometer(mileageStats.starting) : "—"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Ending odometer</span>
              <strong>
                {mileageStats.ending != null ? formatOdometer(mileageStats.ending) : "—"}
              </strong>
            </div>

            <hr className="detail-divider" />

            <div className="detail-row">
              <span>Allowed mileage</span>
              <strong>
                {mileageStats.allowed != null
                  ? `${Math.round(mileageStats.allowed).toLocaleString("en-US")} mi`
                  : "—"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Used mileage</span>
              <strong>
                {mileageStats.used != null
                  ? `${Math.round(mileageStats.used).toLocaleString("en-US")} mi`
                  : "—"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Remaining mileage</span>
              <strong>
                {mileageStats.remaining != null
                  ? `${Math.round(mileageStats.remaining).toLocaleString("en-US")} mi`
                  : "—"}
              </strong>
            </div>

            <div className="detail-row">
              <span>Max observed RPM</span>
              <strong>{formatRpm(selectedTrip.max_engine_rpm)}</strong>
            </div>

            <div className="detail-row">
              <span>Max observed speed</span>
              <strong>{formatSpeed(selectedTrip.max_speed_mph)}</strong>
            </div>

            <div className="detail-row">
              <span>80+ mph events</span>
              <strong>{formatCount(selectedTrip.speed_over_80_count)}</strong>
            </div>

            <div className="detail-row">
              <span>Maintenance</span>
              <strong>
                {maintenanceLoading
                  ? "Loading…"
                  : maintenanceError
                  ? "Unavailable"
                  : maintenanceSummary?.totalOpenTasks != null
                  ? maintenanceSummary.totalOpenTasks > 0
                    ? `${maintenanceSummary.totalOpenTasks} open item(s)`
                    : "No open items"
                  : "—"}
              </strong>
            </div>

            {maintenanceSummary?.totalOpenTasks > 0 ? (
              <div className="detail-subvalue">
                {[
                  maintenanceSummary?.openTaskCounts?.urgent
                    ? `${maintenanceSummary.openTaskCounts.urgent} urgent`
                    : null,
                  maintenanceSummary?.openTaskCounts?.high
                    ? `${maintenanceSummary.openTaskCounts.high} high`
                    : null,
                  maintenanceSummary?.openTaskCounts?.medium
                    ? `${maintenanceSummary.openTaskCounts.medium} medium`
                    : null,
                  maintenanceSummary?.openTaskCounts?.low
                    ? `${maintenanceSummary.openTaskCounts.low} low`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" • ")}
              </div>
            ) : null}

            <div className="detail-row">
              <span>Rental block</span>
              <strong>
                {maintenanceLoading
                  ? "Loading…"
                  : maintenanceSummary?.blocksRental === true
                  ? "Blocked"
                  : "Not blocked"}
              </strong>
            </div>

          </div>

        </div>
      </div>
      {telemetrySnapshotVehicle ? <TelemetrySnapshot vehicle={telemetrySnapshotVehicle}
        onClose={() => setTelemetrySnapshotVehicle(null)} /> : null}
    </aside>
  );
}
