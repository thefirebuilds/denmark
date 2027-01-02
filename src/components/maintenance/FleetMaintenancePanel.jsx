// --------------------------------------------------------------
// /src/components/maintenance/FleetMaintenancePanel.jsx
// Fleet maintenance snapshot + planning + inspection editing.
// --------------------------------------------------------------
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchMaintenanceFleet, mapMaintenanceRequests } from "../../utils/maintenanceRequests";
import { toPng } from "html-to-image";
import GuestSafetySnapshotCard from "./GuestSafetySnapshotCard";
import InspectionItemDrawer from "./InspectionItemDrawer";
import PreflightCard from "./PreflightCard";
import TelemetrySnapshot from "../detail-panel/TelemetrySnapshot";
import { openPrintDialogForElement } from "../../utils/printUtils";
import {
  getFleetLicensePlate,
  getFleetLicenseState,
  getFleetRegistrationMonth,
  getFleetRegistrationYear,
  formatRegistration,
  normalizeVehicleKey,
  findFleetVehicleBySelectedId,
  formatDotCodeForGuest,
  isTaskSatisfiedByRule,
  buildExportFileName,
  formatMiles,
  getVinLast6,
  getNextServiceDue,
  getNextIntervalDueText,
  buildPreflightDueItems,
  buildInspectionHistoryMap,
  buildQueueItemsFromSummary,
  mapRuleStatusToInspectionItem,
  getActiveTrip,
  getReadyForHandoffTrip,
  getEarliestAvailableDate,
  getEarliestAvailableLabel,
  getNextUpcomingTrip,
} from "../../utils/maintUtils";
import { MAINTENANCE_TASKS_UPDATED_EVENT, notifyMaintenanceTasksUpdated } from "../../utils/maintenanceEvents";

function pickFirstFilled(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== "") {
      return value;
    }
  }
  return null;
}

function formatOdometerRecordedAt(value) {
  if (!value) return "unknown date";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown date";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatRuleCountdown(item, currentOdometerMiles) {
  const currentMiles = Number(currentOdometerMiles);
  const nextDueMiles =
    item?.lastEvent?.nextDueMiles != null
      ? Number(item.lastEvent.nextDueMiles)
      : item?.nextDueMiles != null
      ? Number(item.nextDueMiles)
      : null;

  const nextDueDate =
    item?.lastEvent?.nextDueDate || item?.nextDueDate || null;

  const parts = [];

  if (Number.isFinite(currentMiles) && Number.isFinite(nextDueMiles)) {
    const milesRemaining = Math.round(nextDueMiles - currentMiles);

    if (milesRemaining < 0) {
      parts.push(`${Math.abs(milesRemaining).toLocaleString()} mi overdue`);
    } else if (milesRemaining === 0) {
      parts.push("due now");
    } else {
      parts.push(`${milesRemaining.toLocaleString()} mi left`);
    }
  }

  if (nextDueDate) {
    const dueDate = new Date(nextDueDate);
    if (!Number.isNaN(dueDate.getTime())) {
      const today = new Date();
      const dueDay = new Date(dueDate.getFullYear(), dueDate.getMonth(), dueDate.getDate());
      const todayDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const daysRemaining = Math.ceil(
        (dueDay.getTime() - todayDay.getTime()) / (1000 * 60 * 60 * 24)
      );

      if (daysRemaining < 0) {
        parts.push(`${Math.abs(daysRemaining)} day${Math.abs(daysRemaining) === 1 ? "" : "s"} overdue`);
      } else if (daysRemaining === 0) {
        parts.push("due today");
      } else {
        parts.push(`${daysRemaining} day${daysRemaining === 1 ? "" : "s"} left`);
      }
    }
  }

  if (!parts.length) return null;
  return parts.join(" • ");
}

function getRuleCountdownClass(item, currentOdometerMiles) {
  const currentMiles = Number(currentOdometerMiles);
  const nextDueMiles =
    item?.lastEvent?.nextDueMiles != null
      ? Number(item.lastEvent.nextDueMiles)
      : item?.nextDueMiles != null
      ? Number(item.nextDueMiles)
      : null;

  const nextDueDate =
    item?.lastEvent?.nextDueDate || item?.nextDueDate || null;

  let overdue = false;

  if (Number.isFinite(currentMiles) && Number.isFinite(nextDueMiles)) {
    overdue = currentMiles > nextDueMiles;
  }

  if (nextDueDate) {
    const dueDate = new Date(nextDueDate);
    if (!Number.isNaN(dueDate.getTime())) {
      const today = new Date();
      const dueDay = new Date(dueDate.getFullYear(), dueDate.getMonth(), dueDate.getDate());
      const todayDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());

      if (dueDay < todayDay) overdue = true;
    }
  }

  return overdue
    ? "fleet-maintenance-card-ticker fleet-maintenance-card-ticker--overdue"
    : "fleet-maintenance-card-ticker";
}

function buildPreflightData(trips, summary) {
  if (!summary) {
    return {
      windowLabel: "Unknown window",
      dueItems: [],
    };
  }

  const relevantTrips = Array.isArray(trips) ? trips : [];
  const now = new Date();
  let cutoff = null;

  for (const trip of relevantTrips) {
    const start = trip?.trip_start ? new Date(trip.trip_start) : null;
    const end = trip?.trip_end ? new Date(trip.trip_end) : null;

    if (start && end && start <= now && end >= now) {
      cutoff = end;
      break;
    }

    if (start && start > now) {
      cutoff = start;
      break;
    }
  }

  if (!cutoff) cutoff = now;

  const dueItems = buildPreflightDueItems(summary, { cutoff });

  const windowLabel = cutoff.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

  return {
    windowLabel: `Before ${windowLabel}`,
    dueItems,
  };
}

function normalizeTelematicsSourceLabel(source) {
  const value = String(source || "").trim().toLowerCase();
  if (value === "bouncie") return "Bouncie";
  if (value === "dimo") return "DIMO";
  return value ? value.toUpperCase() : "";
}

function formatTelematicsLastCall(value) {
  if (!value) return "No call-in recorded";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown call-in";

  const minutes = Math.max(0, Math.round((Date.now() - date.getTime()) / 60000));
  if (minutes < 60) return `${minutes || 1} min ago`;

  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hr ago`;

  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

function buildTelematicsStatus(fleetVehicle = null) {
  const sources = Array.isArray(fleetVehicle?.telemetry_source)
    ? fleetVehicle.telemetry_source
    : [];
  const sourceLabel = sources
    .map(normalizeTelematicsSourceLabel)
    .filter(Boolean)
    .join(" + ");
  const lastCallRaw =
    fleetVehicle?.telemetry?.last_comm ||
    fleetVehicle?.telemetry?.timestamps?.location_last_updated ||
    fleetVehicle?.telemetry?.timestamps?.ignition_last_updated ||
    null;
  const lastCallDate = lastCallRaw ? new Date(lastCallRaw) : null;
  const ageHours =
    lastCallDate && !Number.isNaN(lastCallDate.getTime())
      ? (Date.now() - lastCallDate.getTime()) / (1000 * 60 * 60)
      : null;
  const tone =
    ageHours == null
      ? "unknown"
      : ageHours <= 24
      ? "pass"
      : ageHours <= 72
      ? "attention"
      : "fail";

  return {
    sourceLabel: sourceLabel || "No telematics source",
    lastCallLabel: formatTelematicsLastCall(lastCallRaw),
    tone,
  };
}

function buildTelemetryLocation(fleetVehicle = null) {
  const location = fleetVehicle?.telemetry?.location || {};
  const lat = Number(location.lat);
  const lon = Number(location.lon);

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }

  return {
    lat,
    lon,
    label: `${lat.toFixed(5)}, ${lon.toFixed(5)}`,
    lastUpdated:
      location.last_updated ||
      fleetVehicle?.telemetry?.timestamps?.location_last_updated ||
      fleetVehicle?.telemetry?.timestamps?.vehicle_last_updated ||
      fleetVehicle?.telemetry?.timestamps?.captured_at ||
      fleetVehicle?.telemetry?.last_comm ||
      null,
  };
}

function buildMilStatus(fleetVehicle = null, liveDiagnostics = null) {
  const mil = liveDiagnostics?.mil || fleetVehicle?.telemetry?.mil || {};
  const count =
    mil.dtc_count === null || mil.dtc_count === undefined || mil.dtc_count === ""
      ? null
      : Number(mil.dtc_count);
  const dtcCountIsZero = Number.isFinite(count) && count === 0;
  const sourceLabel =
    liveDiagnostics?.source === "dimo_latest_signals" ||
    mil.source === "dimo_latest_signals"
      ? "DIMO latest signals"
      : null;
  const sourcedDetail = (detail) =>
    sourceLabel ? `${detail} from ${sourceLabel}` : detail;
  const codes = !dtcCountIsZero && Array.isArray(mil.qualified_dtc_list)
    ? mil.qualified_dtc_list
        .map((item) => {
          if (typeof item === "string") return item;
          return item?.code || item?.dtc || item?.name || "";
        })
        .map((item) => String(item || "").trim().toUpperCase())
        .filter(Boolean)
    : [];
  const lastUpdated = mil.last_updated || null;
  const firstReportedAt = mil.first_reported_at || null;
  const isDimoReading = String(mil.source || liveDiagnostics?.source || "").startsWith(
    "dimo"
  );
  const lastUpdatedMs = lastUpdated ? new Date(lastUpdated).getTime() : NaN;
  const stale =
    mil.stale === true ||
    (isDimoReading &&
      (!Number.isFinite(lastUpdatedMs) || Date.now() - lastUpdatedMs > 15 * 60 * 1000));

  if (stale) {
    const observedState =
      mil.mil_on === true || codes.length || count > 0
        ? codes.length
          ? `Last report contained ${codes.join(", ")}`
          : "Last report contained an active DTC"
        : mil.mil_on === false
        ? "Last report contained no active DTC"
        : "No usable diagnostic state was reported";
    return {
      tone: "unknown",
      label: "Diagnostic status stale",
      detail: sourcedDetail(`${observedState}; current state is unconfirmed`),
      lastUpdated,
      firstReportedAt,
      sourceLabel,
      stale: true,
    };
  }

  if (mil.mil_on === true) {
    return {
      tone: "fail",
      label: codes.length
        ? `Active DTC reported: ${codes.join(", ")}`
        : "Active DTC reported",
      detail: sourcedDetail(
        codes.length
          ? `${codes.length} decoded DTC${codes.length === 1 ? "" : "s"} reported`
          : "A positive DTC count was reported; dashboard lamp state is not verified"
      ),
      lastUpdated,
      firstReportedAt,
      sourceLabel,
    };
  }

  if (codes.length || count > 0) {
    return {
      tone: "fail",
      label: codes.length
        ? `Active DTC reported: ${codes.join(", ")}`
        : `${count} active DTC reported`,
      detail: sourcedDetail("Diagnostic trouble code reported by telematics"),
      lastUpdated,
      firstReportedAt,
      sourceLabel,
    };
  }

  if (mil.mil_on === false) {
    return {
      tone: "pass",
      label: "No active DTC reported",
      detail: sourcedDetail("Fresh provider report contained a zero DTC count"),
      lastUpdated,
      firstReportedAt,
      sourceLabel,
    };
  }

  return {
    tone: "unknown",
    label: "No MIL reading",
    detail: sourcedDetail("No diagnostic status reported yet"),
    lastUpdated,
    firstReportedAt,
    sourceLabel,
  };
}

function formatEngineTemp(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return `${Math.round(num)} F`;
}

function formatSpeedMph(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return `${Math.round(num)} mph`;
}

function formatBatteryVoltage(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "--";
  return `${num.toFixed(2)}v`;
}

function formatBatteryVoltageDate(value) {
  if (!value) return "No date";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "No date";
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

function toDateInputValue(value) {
  if (!value) return "";
  return String(value).slice(0, 10);
}

function formatBatteryAge(value) {
  if (!value) return "unknown";
  const installed = new Date(value);
  if (Number.isNaN(installed.getTime())) return "unknown";

  const now = new Date();
  const months =
    (now.getFullYear() - installed.getFullYear()) * 12 +
    (now.getMonth() - installed.getMonth()) -
    (now.getDate() < installed.getDate() ? 1 : 0);

  if (months < 0) return "Install date in future";
  if (months < 2) return `${Math.max(0, months)} mo old`;

  const years = Math.floor(months / 12);
  const remainingMonths = months % 12;
  if (years <= 0) return `${months} mo old`;
  if (remainingMonths === 0) return `${years} yr old`;
  return `${years} yr ${remainingMonths} mo old`;
}

function formatTelemetryReadingTime(value) {
  if (!value) return "Unknown time";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown time";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatTelemetryReadingValue(value, signal) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "--";
  if (signal === "battery_voltage") return `${num.toFixed(2)}v`;
  if (signal === "coolant_temp") return `${Math.round(num)} F`;
  if (signal === "speed_mph") return `${Math.round(num)} mph`;
  if (signal === "engine_rpm") {
    return `${Math.round(num).toLocaleString("en-US")} RPM`;
  }
  return String(num);
}

function formatTelemetryReadingDate(value) {
  if (!value) return "Unknown date";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown date";
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatTelemetryLag(ms) {
  const minutes = Math.round(ms / 60000);
  if (!Number.isFinite(minutes) || minutes < 1) return "";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours < 24) {
    return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const dayHours = hours % 24;
  return dayHours ? `${days}d ${dayHours}h` : `${days}d`;
}

function formatRawTelemetryReading(reading, signal) {
  const value = Number(reading?.value);
  const rawValue = Number(reading?.rawValue);
  if (!Number.isFinite(value) || !Number.isFinite(rawValue)) return "";
  if (signal !== "coolant_temp") return "";
  if (Math.round(value) === Math.round(rawValue)) return "";
  return `raw ${rawValue.toFixed(1)}`;
}

function formatTelemetryCaptureDetail(reading) {
  if (!reading?.capturedAt || !reading?.recordedAt) return "";
  const captured = new Date(reading.capturedAt);
  const recorded = new Date(reading.recordedAt);
  if (Number.isNaN(captured.getTime()) || Number.isNaN(recorded.getTime())) {
    return "";
  }

  if (Math.abs(captured.getTime() - recorded.getTime()) < 60000) {
    return "";
  }

  const ageAtCollectionMs = captured.getTime() - recorded.getTime();
  if (ageAtCollectionMs < -60000) {
    return [
      `provider time ${formatTelemetryReadingTime(reading.recordedAt)}`,
      "provider timestamp is after collection (clock mismatch)",
    ].join(" / ");
  }

  const lag = formatTelemetryLag(ageAtCollectionMs);
  return [
    `provider time ${formatTelemetryReadingTime(reading.recordedAt)}`,
    lag ? `signal age at collection ${lag}` : "",
  ]
    .filter(Boolean)
    .join(" / ");
}

function getDiagnosticReadingCodes(reading) {
  if (!Array.isArray(reading?.codes)) return [];
  return reading.codes
    .map((item) => {
      if (typeof item === "string") return item;
      return item?.code || item?.dtc || item?.name || "";
    })
    .map((item) => String(item || "").trim().toUpperCase())
    .filter(Boolean);
}

function formatDiagnosticReading(reading) {
  const codes = getDiagnosticReadingCodes(reading);
  const count = Number(reading?.dtcCount);
  if (reading?.milOn === true || codes.length || (Number.isFinite(count) && count > 0)) {
    return "Active DTC reported";
  }
  if (reading?.milOn === false) return "No active DTC reported";
  return "Diagnostic status unknown";
}

function formatDiagnosticReadingDetail(reading) {
  const codes = getDiagnosticReadingCodes(reading);
  if (codes.length) return codes.join(", ");
  const count = Number(reading?.dtcCount);
  if (Number.isFinite(count) && count > 0) {
    return `${count} diagnostic code${count === 1 ? "" : "s"}; codes unavailable`;
  }
  return reading?.milOn === true
    ? "Check-engine light reported; no decoded code"
    : "No active diagnostic codes";
}

function formatDiagnosticIncidentContext(reading) {
  const context = reading?.context || {};
  const parts = [];
  if (typeof context.ignitionOn === "boolean") {
    parts.push(context.ignitionOn ? "ignition on" : "ignition off");
  }
  if (context.speedMph != null && Number.isFinite(Number(context.speedMph))) {
    parts.push(`${Math.round(Number(context.speedMph))} mph`);
  }
  if (context.engineRpm != null && Number.isFinite(Number(context.engineRpm))) {
    parts.push(`${Math.round(Number(context.engineRpm)).toLocaleString("en-US")} RPM`);
  }
  if (
    context.throttlePosition != null &&
    Number.isFinite(Number(context.throttlePosition))
  ) {
    parts.push(`${Number(context.throttlePosition).toFixed(1)} throttle`);
  }
  if (
    context.batteryVoltage != null &&
    Number.isFinite(Number(context.batteryVoltage))
  ) {
    parts.push(`${Number(context.batteryVoltage).toFixed(2)}v`);
  }
  if (
    context.latitude != null &&
    context.longitude != null &&
    Number.isFinite(Number(context.latitude)) &&
    Number.isFinite(Number(context.longitude))
  ) {
    parts.push(
      `GPS ${Number(context.latitude).toFixed(5)}, ${Number(context.longitude).toFixed(5)}`
    );
  }
  if (
    context.altitudeMeters != null &&
    Number.isFinite(Number(context.altitudeMeters))
  ) {
    parts.push(`${Math.round(Number(context.altitudeMeters))} m altitude`);
  }
  return parts.join(" / ");
}

function getTelemetryReadingDisplayTime(reading) {
  return reading?.source === "dimo"
    ? reading?.capturedAt || reading?.recordedAt
    : reading?.recordedAt || reading?.capturedAt;
}

function getDiagnosticReadingDisplayTime(reading) {
  return reading?.recordedAt || reading?.capturedAt;
}

function formatEngineOnContext(reading) {
  const event = reading?.engineOnNearReading;
  if (!event?.at) return "";
  const delta = Number(event.deltaMinutes);
  const deltaText = Number.isFinite(delta)
    ? delta === 0
      ? "same minute"
      : `${delta > 0 ? "+" : ""}${delta.toFixed(1)} min`
    : "within 5 min";
  const basisText =
    event.matchBasis === "capture"
      ? "near Denmark capture"
      : "near DIMO signal";

  return `Engine on ${deltaText} ${basisText} (${formatTelemetryReadingTime(
    event.at
  )})`;
}

function buildEngineTemperatureStatus(fleetVehicle = null) {
  const engine = fleetVehicle?.telemetry?.engine || {};
  const latestTemp = Number(engine.coolant_temp);
  const range = engine.coolant_temp_range || {};
  const minTemp = Number(range.min_f);
  const maxTemp = Number(range.max_f);
  const sampleCount = Number(range.sample_count || 0);
  const latestText = Number.isFinite(latestTemp)
    ? formatEngineTemp(latestTemp)
    : Number.isFinite(maxTemp)
    ? `${formatEngineTemp(maxTemp)} peak`
    : "No reading";
  const rangeText =
    Number.isFinite(minTemp) && Number.isFinite(maxTemp)
      ? `${formatEngineTemp(minTemp)} - ${formatEngineTemp(maxTemp)}`
      : "Range unavailable";
  const overtemp = Boolean(
    engine.overtemp ||
      range.last_overtemp_at ||
      (Number.isFinite(latestTemp) && latestTemp >= 240) ||
      (Number.isFinite(maxTemp) && maxTemp >= 240)
  );
  const warm = !overtemp && Number.isFinite(maxTemp) && maxTemp >= 225;
  const tone = overtemp
    ? "fail"
    : warm
    ? "attention"
    : Number.isFinite(latestTemp) || sampleCount > 0
    ? "pass"
    : "unknown";
  const detail = overtemp
    ? `Overtemp alert${range.last_overtemp_at ? ` at ${formatTelematicsLastCall(range.last_overtemp_at)}` : ""}`
    : sampleCount > 0
    ? `14-day range: ${rangeText}`
    : "No DIMO engine temp history";

  return {
    latestText,
    rangeText,
    detail,
    tone,
  };
}

function formatEngineRpm(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return `${Math.round(num).toLocaleString("en-US")} RPM`;
}

function buildEngineRpmStatus(fleetVehicle = null) {
  const engine = fleetVehicle?.telemetry?.engine || {};
  const latestRpm = Number(engine.rpm);
  const range = engine.rpm_range || {};
  const maxRpm = Number(range.max_rpm);
  const sampleCount = Number(range.sample_count || 0);
  const latestText = Number.isFinite(latestRpm)
    ? formatEngineRpm(latestRpm)
    : Number.isFinite(maxRpm)
    ? `${formatEngineRpm(maxRpm)} peak`
    : "No reading";
  const maxText = Number.isFinite(maxRpm)
    ? formatEngineRpm(maxRpm)
    : "Max unavailable";
  const detail =
    sampleCount > 0
      ? `14-day observed max: ${maxText}`
      : "No DIMO tachometer history";

  return {
    latestText,
    maxText,
    detail,
    tone: Number.isFinite(latestRpm) || sampleCount > 0 ? "pass" : "unknown",
  };
}

function buildSpeedStatus(fleetVehicle = null) {
  const telemetry = fleetVehicle?.telemetry || {};
  const activeTrip = fleetVehicle?.active_trip || telemetry.active_trip || {};
  const tripMaxSpeed = Number(activeTrip.max_speed_mph);
  const currentSpeed = Number(telemetry.speed);
  const speedLastUpdated =
    telemetry.timestamps?.speed_last_updated ||
    telemetry.timestamps?.vehicle_last_updated ||
    telemetry.timestamps?.captured_at ||
    null;
  const latestText = Number.isFinite(tripMaxSpeed)
    ? formatSpeedMph(tripMaxSpeed)
    : Number.isFinite(currentSpeed)
    ? formatSpeedMph(currentSpeed)
    : "No reading";
  const detail = Number.isFinite(tripMaxSpeed)
    ? `High speed during current trip${
        Number(activeTrip.speed_over_80_count) > 0
          ? `, ${Number(activeTrip.speed_over_80_count)} over 80 mph`
          : ""
      }`
    : speedLastUpdated
    ? `Last speed sample ${formatTelematicsLastCall(speedLastUpdated)}`
    : "No speed history";

  return {
    latestText,
    detail,
    tone: Number.isFinite(tripMaxSpeed) || Number.isFinite(currentSpeed)
      ? "pass"
      : "unknown",
  };
}

function mapMaintenanceSummaryToVehicle(
  summary,
  fallbackId,
  fleetVehicle = null,
  liveDiagnostics = null
) {
  if (!summary?.vehicle) return null;

  const sourceVehicle = summary.vehicle;
  const tasks = Array.isArray(summary.tasks) ? summary.tasks : [];
  const ruleStatuses = Array.isArray(summary.ruleStatuses)
    ? summary.ruleStatuses
    : [];
  const notes = Array.isArray(summary.guestVisibleConditionNotes)
    ? summary.guestVisibleConditionNotes
        .map((note) => {
          if (typeof note === "string") return note.trim();
          if (note && typeof note === "object") {
            return String(note.description || note.title || "").trim();
          }
          return "";
        })
        .filter(Boolean)
    : [];

  const historyMap = buildInspectionHistoryMap(summary);
  const oilServiceDue = getNextServiceDue(summary, {
    ruleCodes: ["oil_change", "brake_inspection"],
    label: "Next service due",
  });
  const nextServiceDue =
    oilServiceDue?.text && oilServiceDue.text !== "Unknown"
      ? oilServiceDue
      : getNextServiceDue(summary);

  const actionableTasks = tasks.filter(
    (task) =>
      String(task?.status || "").toLowerCase() === "open" &&
      !isTaskSatisfiedByRule(task, summary)
  );

  const hasBlockingIssue = Boolean(
    summary.blocksRental || summary.blocksGuestExport
  );
  const hasNeedsReview = Boolean(summary.needsReview);
  const hasOpenTasks = actionableTasks.length > 0;

  const overallStatus =
    hasBlockingIssue || hasNeedsReview || hasOpenTasks ? "attention" : "pass";

  const plate = pickFirstFilled(
    sourceVehicle.license_plate,
    sourceVehicle.licensePlate,
    sourceVehicle.plate,
    fleetVehicle?.license_plate
  );

  const licenseState = pickFirstFilled(
    sourceVehicle.registration?.state,
    sourceVehicle.license_state,
    sourceVehicle.licenseState,
    fleetVehicle?.registration?.state,
    fleetVehicle?.license_state
  );

  const registrationMonth = pickFirstFilled(
    sourceVehicle.registration?.month,
    sourceVehicle.registration_month,
    sourceVehicle.registrationMonth,
    fleetVehicle?.registration?.month,
    fleetVehicle?.registration_month
  );

  const registrationYear = pickFirstFilled(
    sourceVehicle.registration?.year,
    sourceVehicle.registration_year,
    sourceVehicle.registrationYear,
    fleetVehicle?.registration?.year,
    fleetVehicle?.registration_year
  );

  return {
    id:
      fallbackId ||
      normalizeVehicleKey(sourceVehicle.nickname || sourceVehicle.vin || "vehicle"),
    nickname: sourceVehicle.nickname,
    year: sourceVehicle.year,
    make: sourceVehicle.make,
    model: sourceVehicle.model,
    vin: sourceVehicle.vin || null,
    vin_last6: getVinLast6(sourceVehicle.vin),
    rockauto_url:
      sourceVehicle.rockauto_url ||
      sourceVehicle.rockautoUrl ||
      fleetVehicle?.rockauto_url ||
      fleetVehicle?.rockautoUrl ||
      "",
    currentOdometerMiles:
      summary.currentOdometerMiles ?? sourceVehicle.currentOdometerMiles ?? null,
    currentOdometerSource:
      summary.currentOdometerSource ?? sourceVehicle.currentOdometerSource ?? null,
    onboardingOdometerMiles:
      summary.onboardingOdometerMiles ??
      sourceVehicle.onboardingOdometerMiles ??
      null,
    totalTuroMiles:
      summary.totalTuroMiles ?? sourceVehicle.totalTuroMiles ?? null,
    countedTuroMileageTrips:
      summary.countedTuroMileageTrips ??
      sourceVehicle.countedTuroMileageTrips ??
      null,
    next_service_due: nextServiceDue,
    plate: plate || "—",
    license_plate: plate || "",
    license_state: licenseState || "TX",
    registration_month: registrationMonth ?? "",
    registration_year: registrationYear ?? "",
    registration_expires:
      sourceVehicle.registration?.code ||
      formatRegistration(registrationMonth, registrationYear),
    onboarding_date:
      sourceVehicle.onboarding_date ||
      sourceVehicle.onboardingDate ||
      fleetVehicle?.onboarding_date ||
      fleetVehicle?.onboardingDate ||
      fleetVehicle?.effective_onboarding_date ||
      null,
    onboarding_date_source:
      sourceVehicle.onboarding_date_source ||
      fleetVehicle?.onboarding_date_source ||
      "",
    lockbox_pin:
      pickFirstFilled(
        sourceVehicle.lockbox_pin,
        sourceVehicle.lockboxPin,
        fleetVehicle?.lockbox_pin,
        fleetVehicle?.lockboxPin
      ) || "",
    lockbox_pin_public:
      sourceVehicle.lockbox_pin_public ??
      sourceVehicle.lockboxPinPublic ??
      fleetVehicle?.lockbox_pin_public ??
      fleetVehicle?.lockboxPinPublic ??
      true,
    lockboxPinPublic:
      sourceVehicle.lockboxPinPublic ??
      sourceVehicle.lockbox_pin_public ??
      fleetVehicle?.lockboxPinPublic ??
      fleetVehicle?.lockbox_pin_public ??
      true,
    battery_installed_at:
      sourceVehicle.battery_installed_at ||
      sourceVehicle.batteryInstalledAt ||
      fleetVehicle?.battery_installed_at ||
      fleetVehicle?.batteryInstalledAt ||
      null,
    rentable: !summary.blocksRental,
    in_service: fleetVehicle?.in_service !== false,
    map_vehicle_id: fleetVehicle?.id ?? sourceVehicle.id ?? fallbackId,
    overall_status: overallStatus,
    export_ready: !summary.blocksGuestExport,
    telematics: buildTelematicsStatus(fleetVehicle),
    telemetry_location: buildTelemetryLocation(fleetVehicle),
    battery_voltage_health:
      summary.batteryVoltageHealth || sourceVehicle.batteryVoltageHealth || null,
    mil_status: buildMilStatus(fleetVehicle, liveDiagnostics),
    engine_temperature: buildEngineTemperatureStatus(fleetVehicle),
    engine_rpm: buildEngineRpmStatus(fleetVehicle),
    speed_status: buildSpeedStatus(fleetVehicle),
    body_condition: notes.length ? "documented" : "good",
    body_note_count: notes.length,
    body_notes: notes.length
      ? notes
      : ["No guest-visible cosmetic notes recorded"],
    inspection_items: ruleStatuses.map((rule) =>
      mapRuleStatusToInspectionItem(rule, historyMap)
    ),
    queue_items: buildQueueItemsFromSummary(summary, historyMap),
  };
}

function getStatusLabel(status) {
  if (status === "pass") return "Pass";
  if (status === "fail") return "Fail";
  if (status === "attention") return "Needs attention";
  return "Unknown";
}

function getStatusIcon(status) {
  if (status === "pass") return "✅";
  if (status === "fail") return "❌";
  if (status === "attention") return "🟡";
  return "•";
}

function buildFleetPlanningCard(vehicle, trips, summary) {
  const historyMap = buildInspectionHistoryMap(summary);
  const readyForHandoff = Boolean(getReadyForHandoffTrip(trips));
  const activeTrip = getActiveTrip(trips);
  const maintenanceEligible = !readyForHandoff && !activeTrip;
  const queueItems = maintenanceEligible
    ? buildQueueItemsFromSummary(summary, historyMap)
    : [];

  const blockingItems = queueItems.filter(
    (item) =>
      item?.task?.blocks_rental ||
      item?.task?.blocks_guest_export ||
      item?.blocksRentalWhenOverdue ||
      item?.blocksGuestExportWhenOverdue
  );

  const attentionItems = queueItems.filter((item) => !blockingItems.includes(item));

  return {
    id: normalizeVehicleKey(vehicle.nickname || vehicle.vin || vehicle.id),
    vin: vehicle.vin || null,
    nickname: vehicle.nickname || "Unknown",
    year: vehicle.year || "—",
    make: vehicle.make || "",
    model: vehicle.model || "",
    currentOdometerMiles:
      summary?.currentOdometerMiles ??
      summary?.vehicle?.currentOdometerMiles ??
      vehicle.current_odometer_miles ??
      vehicle.currentOdometerMiles ??
      null,
    nextAvailableDate: getEarliestAvailableDate(trips),
    nextOffTrip:
      activeTrip || readyForHandoff
        ? getEarliestAvailableLabel(trips)
        : "Available now",
    readyForHandoff,
    maintenanceEligible,
    totalOpenItems: queueItems.length,
    blockingCount: blockingItems.length,
    attentionCount: attentionItems.length,
    items: queueItems,
  };
}

function getPlanningDate(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return new Date();
  return date;
}

function getPlanningDateSortValue(value) {
  const date = getPlanningDate(value);
  if (date.getFullYear() >= 9000) return Number.NEGATIVE_INFINITY;
  return date.getTime();
}

function getPlanningDateKey(value) {
  const date = getPlanningDate(value);
  if (date.getFullYear() >= 9000) return "overdue";

  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function getPlanningDateLabel(value) {
  const date = getPlanningDate(value);
  if (date.getFullYear() >= 9000) return "Overdue";

  return date.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
  });
}

function formatOnboardingDate(value) {
  if (!value) return "Not set";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Not set";

  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatCountLabel(value, singular, plural = `${singular}s`) {
  const count = Number(value) || 0;
  return `${count.toLocaleString("en-US")} ${count === 1 ? singular : plural}`;
}

function sortFleetPlanningCards(cards) {
  return [...cards].sort((a, b) => {
    const aDate = getPlanningDateSortValue(a.nextAvailableDate);
    const bDate = getPlanningDateSortValue(b.nextAvailableDate);
    if (aDate !== bDate) return aDate - bDate;

    if (b.blockingCount !== a.blockingCount) {
      return b.blockingCount - a.blockingCount;
    }

    if (b.totalOpenItems !== a.totalOpenItems) {
      return b.totalOpenItems - a.totalOpenItems;
    }

    return String(a.nickname || "").localeCompare(String(b.nickname || ""));
  });
}

function sortFleetPlanningItems(items) {
  return [...(items || [])].sort((a, b) => {
    const aBlocks =
      a?.task?.blocks_rental ||
      a?.task?.blocks_guest_export ||
      a?.blocksRentalWhenOverdue ||
      a?.blocksGuestExportWhenOverdue;
    const bBlocks =
      b?.task?.blocks_rental ||
      b?.task?.blocks_guest_export ||
      b?.blocksRentalWhenOverdue ||
      b?.blocksGuestExportWhenOverdue;

    if (Boolean(bBlocks) !== Boolean(aBlocks)) {
      return Number(Boolean(bBlocks)) - Number(Boolean(aBlocks));
    }

    return String(a.title || "").localeCompare(String(b.title || ""));
  });
}

function groupFleetPlanningCardsByDate(cards) {
  const groups = new Map();

  for (const card of cards || []) {
    if (!card || !Array.isArray(card.items) || card.items.length === 0) continue;

    const key = getPlanningDateKey(card.nextAvailableDate);

    if (!groups.has(key)) {
      groups.set(key, {
        key,
        label: getPlanningDateLabel(card.nextAvailableDate),
        nextAvailableDate: card.nextAvailableDate,
        vehicles: [],
      });
    }

    groups.get(key).vehicles.push({
      ...card,
      items: sortFleetPlanningItems(card.items),
    });
  }

  return Array.from(groups.values())
    .sort((a, b) => {
      const dateDiff =
        getPlanningDateSortValue(a.nextAvailableDate) -
        getPlanningDateSortValue(b.nextAvailableDate);
      if (dateDiff !== 0) return dateDiff;
      return String(a.label || "").localeCompare(String(b.label || ""));
    })
    .map((group) => ({
      ...group,
      vehicles: sortFleetPlanningCards(group.vehicles),
    }));
}

export default function FleetMaintenancePanel({
  selectedVehicleId,
  onOpenVehicleMap,
}) {
  const cardRef = useRef(null);
  const preflightRef = useRef(null);

  const [vehicleTrips, setVehicleTrips] = useState([]);
  const [maintenanceRevision, setMaintenanceRevision] = useState(0);

  useEffect(() => {
    const refresh = () => setMaintenanceRevision((value) => value + 1);
    window.addEventListener(MAINTENANCE_TASKS_UPDATED_EVENT, refresh);
    return () => window.removeEventListener(MAINTENANCE_TASKS_UPDATED_EVENT, refresh);
  }, []);
  const [exporting, setExporting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [savingInspection, setSavingInspection] = useState(false);

  const [fleetVehicles, setFleetVehicles] = useState([]);
  const [fleetLoading, setFleetLoading] = useState(false);
  const [fleetLoadError, setFleetLoadError] = useState("");

  const isFleetPlanningMode = !selectedVehicleId;
  const [fleetPlanningCards, setFleetPlanningCards] = useState([]);
  const [fleetPlanningLoading, setFleetPlanningLoading] = useState(false);
  const [fleetPlanningError, setFleetPlanningError] = useState("");

  const [maintenanceSummary, setMaintenanceSummary] = useState(null);
  const [summaryLoadError, setSummaryLoadError] = useState("");

  const [editingBodyNotes, setEditingBodyNotes] = useState(false);
  const [savingBodyNotes, setSavingBodyNotes] = useState(false);
  const [bodyNotesError, setBodyNotesError] = useState("");
  const [bodyNotesText, setBodyNotesText] = useState("");

  const [editingRegistration, setEditingRegistration] = useState(false);
  const [savingRegistration, setSavingRegistration] = useState(false);
  const [registrationError, setRegistrationError] = useState("");
  const [savingMaintenanceMode, setSavingMaintenanceMode] = useState(false);
  const [maintenanceModeError, setMaintenanceModeError] = useState("");
  const [registrationForm, setRegistrationForm] = useState({
    license_plate: "",
    license_state: "TX",
    registration_month: "",
    registration_year: "",
  });
  const [editingLockboxPin, setEditingLockboxPin] = useState(false);
  const [savingLockboxPin, setSavingLockboxPin] = useState(false);
  const [lockboxPinError, setLockboxPinError] = useState("");
  const [lockboxPinForm, setLockboxPinForm] = useState("");
  const [lockboxPinPublicForm, setLockboxPinPublicForm] = useState(true);
  const [editingBatteryAge, setEditingBatteryAge] = useState(false);
  const [savingBatteryAge, setSavingBatteryAge] = useState(false);
  const [batteryAgeError, setBatteryAgeError] = useState("");
  const [batteryInstalledAtForm, setBatteryInstalledAtForm] = useState("");

  const [addingCustomRule, setAddingCustomRule] = useState(false);
  const [savingCustomRule, setSavingCustomRule] = useState(false);
  const [customRuleError, setCustomRuleError] = useState("");
  const [customRuleForm, setCustomRuleForm] = useState({
    title: "",
    category: "service",
    intervalMiles: "",
    intervalDays: "",
    dueSoonMiles: "500",
    dueSoonDays: "14",
    blocksRentalWhenOverdue: false,
    blocksGuestExportWhenOverdue: false,
    requiresPassResult: false,
    saveAsTemplate: false,
  });
  const [addingTodo, setAddingTodo] = useState(false);
  const [savingTodo, setSavingTodo] = useState(false);
  const [todoError, setTodoError] = useState("");
  const [todoForm, setTodoForm] = useState({
    needsParts: false,
    title: "",
    description: "",
    priority: "medium",
    estimatedLaborHours: "",
    blocksRental: false,
    blocksGuestExport: false,
  });
  const [savingOdometer, setSavingOdometer] = useState(false);
  const [odometerError, setOdometerError] = useState("");
  const [odometerForm, setOdometerForm] = useState({
    odometerMiles: "",
    note: "",
    isCorrection: false,
  });
  const [maintenanceTemplates, setMaintenanceTemplates] = useState([]);
  const [templateLoadError, setTemplateLoadError] = useState("");

  const [selectedInspectionItem, setSelectedInspectionItem] = useState(null);
  const [inspectionDrawerOpen, setInspectionDrawerOpen] = useState(false);
  const [inspectionVehicle, setInspectionVehicle] = useState(null);
  const [telemetryHistory, setTelemetryHistory] = useState(null);
  const [telemetrySnapshotVehicle, setTelemetrySnapshotVehicle] = useState(null);
  const [telemetryHistoryLoading, setTelemetryHistoryLoading] = useState(false);
  const [telemetryHistoryError, setTelemetryHistoryError] = useState("");
  const [liveDimoDiagnostics, setLiveDimoDiagnostics] = useState(null);
  const [liveDimoDiagnosticsError, setLiveDimoDiagnosticsError] = useState("");

  const selectedFleetVehicle = useMemo(() => {
    return findFleetVehicleBySelectedId(fleetVehicles, selectedVehicleId);
  }, [fleetVehicles, selectedVehicleId]);

  const selectedDimoToken = selectedFleetVehicle?.dimo_token_id || null;
  const currentLiveDimoDiagnostics =
    liveDimoDiagnostics &&
    selectedDimoToken &&
    String(liveDimoDiagnostics.tokenId) === String(selectedDimoToken)
      ? liveDimoDiagnostics
      : null;

  const fleetPlanningGroups = useMemo(
    () => groupFleetPlanningCardsByDate(fleetPlanningCards),
    [fleetPlanningCards]
  );

  const liveVehicle = useMemo(() => {
    if (!maintenanceSummary) return null;

    return mapMaintenanceSummaryToVehicle(
      maintenanceSummary,
      normalizeVehicleKey(selectedVehicleId),
      selectedFleetVehicle,
      currentLiveDimoDiagnostics
    );
  }, [
    maintenanceSummary,
    selectedVehicleId,
    selectedFleetVehicle,
    currentLiveDimoDiagnostics,
  ]);

  useEffect(() => {
    let cancelled = false;

    async function loadFleetVehicles() {
      try {
        if (!cancelled) {
          setFleetLoading(true);
          setFleetLoadError("");
        }

        const res = await fetchMaintenanceFleet();

        if (!res.ok) {
          const errorBody = await res.json().catch(() => null);
          throw new Error(errorBody?.error || `HTTP ${res.status}`);
        }

        const vehicles = await res.json();

        if (!cancelled) {
          setFleetVehicles(Array.isArray(vehicles) ? vehicles : []);
        }

        fetch("/api/vehicles/cached-status")
          .then((cachedRes) => (cachedRes.ok ? cachedRes.json() : []))
          .then((cachedVehicles) => {
            if (cancelled || !Array.isArray(cachedVehicles)) return;

            const cachedByVin = new Map(
              cachedVehicles
                .filter((vehicle) => vehicle?.vin)
                .map((vehicle) => [String(vehicle.vin).toLowerCase(), vehicle])
            );

            setFleetVehicles((current) =>
              (current || []).map((vehicle) => {
                const cached = cachedByVin.get(String(vehicle?.vin || "").toLowerCase());
                return cached ? { ...vehicle, ...cached } : vehicle;
              })
            );
          })
          .catch((err) => {
            console.warn("Cached fleet telemetry enrichment failed:", err);
          });
      } catch (err) {
        console.error("Failed to load fleet vehicles:", err);

        if (!cancelled) {
          setFleetVehicles([]);
          setFleetLoadError(err.message || "Failed to load fleet vehicles");
        }
      } finally {
        if (!cancelled) setFleetLoading(false);
      }
    }

    loadFleetVehicles();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadLiveDimoDiagnostics() {
      if (!selectedDimoToken) {
        setLiveDimoDiagnostics(null);
        setLiveDimoDiagnosticsError("");
        return;
      }

      try {
        setLiveDimoDiagnostics(null);
        setLiveDimoDiagnosticsError("");

        const res = await fetch(
          `/api/dimo/vehicles/${encodeURIComponent(
            selectedDimoToken
          )}/latest-diagnostics`
        );

        const body = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(body?.error || `HTTP ${res.status}`);
        }

        if (!cancelled) {
          setLiveDimoDiagnostics(body);
        }
      } catch (err) {
        console.warn("DIMO latest diagnostics unavailable:", err);
        if (!cancelled) {
          setLiveDimoDiagnosticsError(
            err.message || "DIMO latest diagnostics unavailable"
          );
        }
      }
    }

    loadLiveDimoDiagnostics();

    return () => {
      cancelled = true;
    };
  }, [selectedDimoToken]);

  const loadMaintenanceTemplates = useCallback(async () => {
    try {
      const res = await fetch("/api/maintenance-rule-templates");

      if (!res.ok) {
        const errorBody = await res.json().catch(() => null);
        throw new Error(errorBody?.error || `HTTP ${res.status}`);
      }

      const body = await res.json();
      setMaintenanceTemplates(Array.isArray(body?.templates) ? body.templates : []);
      setTemplateLoadError("");
    } catch (err) {
      console.error("Failed to load maintenance templates:", err);
      setMaintenanceTemplates([]);
      setTemplateLoadError(err.message || "Failed to load maintenance templates.");
    }
  }, []);

  useEffect(() => {
    loadMaintenanceTemplates();
  }, [loadMaintenanceTemplates]);

  useEffect(() => {
    setOdometerError("");
    setOdometerForm({
      odometerMiles:
        maintenanceSummary?.currentOdometerMiles != null
          ? String(maintenanceSummary.currentOdometerMiles)
          : "",
      note: "",
      isCorrection: false,
    });
  }, [maintenanceSummary?.currentOdometerMiles, selectedFleetVehicle?.vin]);

  const loadSelectedVehicleMaintenance = useCallback(async () => {
    if (!selectedFleetVehicle?.vin) {
      setMaintenanceSummary(null);
      setSummaryLoadError("");
      return;
    }

    const res = await fetch(
      `/api/vehicles/${encodeURIComponent(
        selectedFleetVehicle.vin
      )}/maintenance-summary`
    );

    if (!res.ok) {
      const errorBody = await res.json().catch(() => null);
      throw new Error(errorBody?.error || `HTTP ${res.status}`);
    }

    const summary = await res.json();

    setSummaryLoadError("");
    setMaintenanceSummary(summary);
  }, [selectedFleetVehicle?.vin]);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      if (!selectedFleetVehicle?.vin) {
        if (!cancelled) {
          setMaintenanceSummary(null);
          setSummaryLoadError("");
        }
        return;
      }

      try {
        if (!cancelled) setLoading(true);

        const res = await fetch(
          `/api/vehicles/${encodeURIComponent(
            selectedFleetVehicle.vin
          )}/maintenance-summary`
        );

        if (!res.ok) {
          const errorBody = await res.json().catch(() => null);
          throw new Error(errorBody?.error || `HTTP ${res.status}`);
        }

        const summary = await res.json();

        if (!cancelled) {
          setSummaryLoadError("");
          setMaintenanceSummary(summary);
        }
      } catch (err) {
        console.error(
          `Failed to load maintenance summary for ${selectedVehicleId}:`,
          err
        );

        if (!cancelled) {
          setMaintenanceSummary(null);
          setSummaryLoadError(
            err.message || "Failed to load live maintenance summary."
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    run();

    return () => {
      cancelled = true;
    };
  }, [selectedFleetVehicle?.vin, selectedVehicleId, maintenanceRevision]);

  useEffect(() => {
    let cancelled = false;

    async function loadFleetPlanningCards() {
      if (!isFleetPlanningMode) {
        if (!cancelled) {
          setFleetPlanningCards([]);
          setFleetPlanningError("");
          setFleetPlanningLoading(false);
        }
        return;
      }

      try {
        if (!cancelled) {
          setFleetPlanningLoading(true);
          setFleetPlanningError("");
        }

        const vehicleRes = await fetchMaintenanceFleet();
        if (!vehicleRes.ok) throw new Error(`Vehicle list HTTP ${vehicleRes.status}`);

        const vehicleData = await vehicleRes.json();
        const vehicles = Array.isArray(vehicleData) ? vehicleData : [];

        const vehicleTripPairs = await mapMaintenanceRequests(
          vehicles, async (vehicle) => {
            const vehicleId = normalizeVehicleKey(
              vehicle.turo_vehicle_id ||
                vehicle.nickname ||
                vehicle.vin ||
                vehicle.id ||
                vehicle.dimo_token_id ||
                vehicle.bouncie_vehicle_id
            );

            try {
              const tripsRes = await fetch(
                `/api/trips/vehicle/${vehicleId}?mode=relevant`
              );

              if (!tripsRes.ok) throw new Error(`Trip status HTTP ${tripsRes.status}`);

              const tripData = await tripsRes.json();
              return { vehicle, trips: Array.isArray(tripData) ? tripData : [] };
            } catch (err) {
              console.error(`Failed to load trips for ${vehicleId}:`, err);
              return { vehicle, trips: [] };
            }
          }, () => cancelled
        );

        if (!cancelled) {
          setFleetPlanningCards([]);
        }

        await mapMaintenanceRequests(
          vehicleTripPairs.filter(Boolean), async ({ vehicle, trips }) => {
            try {
              const summaryRes = await fetch(
                `/api/vehicles/${encodeURIComponent(
                  vehicle.vin
                )}/maintenance-summary?refreshOdometer=0`
              );

              if (!summaryRes.ok) {
                throw new Error(`Maintenance summary HTTP ${summaryRes.status}`);
              }

              const summary = await summaryRes.json();
              const card = buildFleetPlanningCard(vehicle, trips, summary);

              if (!cancelled && card?.totalOpenItems > 0) {
                setFleetPlanningCards((current) =>
                  sortFleetPlanningCards([
                    ...current.filter((item) => item.id !== card.id),
                    card,
                  ])
                );
              }
            } catch (err) {
              console.error(
                `Failed to load planning card for ${vehicle.nickname}:`,
                err
              );
            }
          }, () => cancelled
        );
      } catch (err) {
        console.error("Failed to load fleet planning cards:", err);
        if (!cancelled) {
          setFleetPlanningCards([]);
          setFleetPlanningError(
            err.message || "Failed to load fleet planning cards."
          );
        }
      } finally {
        if (!cancelled) setFleetPlanningLoading(false);
      }
    }

    loadFleetPlanningCards();

    return () => {
      cancelled = true;
    };
  }, [isFleetPlanningMode, maintenanceRevision]);

  useEffect(() => {
    let cancelled = false;

    async function loadTrips() {
      if (!selectedFleetVehicle) return;

      try {
        const vehicleId = normalizeVehicleKey(
          selectedFleetVehicle.nickname ||
            selectedFleetVehicle.vin ||
            selectedFleetVehicle.id ||
            selectedFleetVehicle.dimo_token_id ||
            selectedFleetVehicle.bouncie_vehicle_id
        );

        const res = await fetch(
          `/api/trips/vehicle/${vehicleId}?mode=relevant`
        );

        if (!res.ok) throw new Error("Trip load failed");

        const data = await res.json();

        if (!cancelled) setVehicleTrips(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error("Failed to load trips:", err);
        if (!cancelled) setVehicleTrips([]);
      }
    }

    loadTrips();

    return () => {
      cancelled = true;
    };
  }, [selectedFleetVehicle]);

  const preflightData = useMemo(() => {
    return buildPreflightData(vehicleTrips, maintenanceSummary);
  }, [vehicleTrips, maintenanceSummary]);

  const nextUpcomingTrip = useMemo(() => {
    return getNextUpcomingTrip(vehicleTrips);
  }, [vehicleTrips]);

  const guestSnapshotTrip = useMemo(() => {
    return getActiveTrip(vehicleTrips) || nextUpcomingTrip || null;
  }, [vehicleTrips, nextUpcomingTrip]);

  const vehicle = useMemo(() => {
    const withDiagnosticsFallbackNotice = (candidate) => {
      if (
        !candidate ||
        !selectedDimoToken ||
        currentLiveDimoDiagnostics ||
        !liveDimoDiagnosticsError
      ) {
        return candidate;
      }

      return {
        ...candidate,
        mil_status: {
          ...(candidate.mil_status || {}),
          detail: `${
            candidate.mil_status?.detail || "No diagnostic status reported"
          }; DIMO latest unavailable, showing cached status`,
        },
      };
    };

    if (liveVehicle) return withDiagnosticsFallbackNotice(liveVehicle);

    if (selectedFleetVehicle) {
      return withDiagnosticsFallbackNotice({
        id: normalizeVehicleKey(
          selectedFleetVehicle.nickname || selectedFleetVehicle.vin
        ),
        nickname: selectedFleetVehicle.nickname || "Unknown vehicle",
        year: selectedFleetVehicle.year,
        make: selectedFleetVehicle.make,
        model: selectedFleetVehicle.model,
        vin: selectedFleetVehicle.vin || null,
        vin_last6: getVinLast6(selectedFleetVehicle?.vin),
        rockauto_url:
          selectedFleetVehicle.rockauto_url ||
          selectedFleetVehicle.rockautoUrl ||
          "",
        next_service_due: {
          miles: null,
          date: null,
          estimatedDate: null,
          avgDailyMiles: null,
          text: "Unknown",
        },
        currentOdometerMiles: null,
        onboardingOdometerMiles: null,
        totalTuroMiles: null,
        countedTuroMileageTrips: null,
        plate: selectedFleetVehicle.license_plate || "—",
        license_plate: selectedFleetVehicle.license_plate || "",
        license_state: selectedFleetVehicle.license_state || "TX",
        registration_month: selectedFleetVehicle.registration_month ?? "",
        registration_year: selectedFleetVehicle.registration_year ?? "",
        registration_expires: formatRegistration(
          selectedFleetVehicle.registration_month,
          selectedFleetVehicle.registration_year
        ),
        lockbox_pin:
          selectedFleetVehicle.lockbox_pin ||
          selectedFleetVehicle.lockboxPin ||
          "",
        rentable: true,
        overall_status: "attention",
        export_ready: false,
        telematics: buildTelematicsStatus(selectedFleetVehicle),
        battery_voltage_health: null,
        mil_status: buildMilStatus(selectedFleetVehicle, currentLiveDimoDiagnostics),
        engine_temperature: buildEngineTemperatureStatus(selectedFleetVehicle),
        engine_rpm: buildEngineRpmStatus(selectedFleetVehicle),
        speed_status: buildSpeedStatus(selectedFleetVehicle),
        body_condition: "unknown",
        body_notes: ["Loading live maintenance summary…"],
        inspection_items: [],
        outstanding_items: [],
      });
    }

    return {
      id: normalizeVehicleKey(selectedVehicleId || "vehicle"),
      nickname: "Unknown vehicle",
      year: "—",
      make: "",
      model: "",
      vin: null,
      vin_last6: "Unknown",
      next_service_due: {
        miles: null,
        date: null,
        estimatedDate: null,
        avgDailyMiles: null,
        text: "Unknown",
      },
      currentOdometerMiles: null,
      onboardingOdometerMiles: null,
      totalTuroMiles: null,
      countedTuroMileageTrips: null,
      plate: "—",
      registration_expires: "—",
      rentable: false,
      overall_status: "attention",
      export_ready: false,
      telematics: buildTelematicsStatus(null),
      battery_voltage_health: null,
      mil_status: buildMilStatus(null),
      engine_temperature: buildEngineTemperatureStatus(null),
      engine_rpm: buildEngineRpmStatus(null),
      speed_status: buildSpeedStatus(null),
      body_condition: "unknown",
      body_notes: fleetLoadError
        ? [fleetLoadError]
        : summaryLoadError
        ? [summaryLoadError]
        : fleetLoading
        ? ["Loading fleet vehicles…"]
        : loading
        ? ["Loading live maintenance summary…"]
        : ["Vehicle not found in live fleet feed."],
      inspection_items: [],
      outstanding_items: [],
    };
  }, [
    selectedVehicleId,
    liveVehicle,
    selectedFleetVehicle,
    selectedDimoToken,
    currentLiveDimoDiagnostics,
    liveDimoDiagnosticsError,
    fleetLoadError,
    fleetLoading,
    summaryLoadError,
    loading,
  ]);

  const title = `${vehicle.nickname} • ${vehicle.year} ${vehicle.make} ${vehicle.model}`;

  const maintenanceModeEnabled = selectedFleetVehicle?.in_service === false;
  const supportVehicleEnabled = selectedFleetVehicle?.trip_eligible === false;
  const showGuestFacingPresentment = !supportVehicleEnabled;

  async function openTelemetryHistory(signal) {
    const selector =
      vehicle.vin ||
      selectedFleetVehicle?.vin ||
      selectedFleetVehicle?.nickname ||
      selectedFleetVehicle?.id ||
      vehicle.nickname ||
      selectedVehicleId;

    if (!selector) {
      setTelemetryHistoryError("No vehicle selector available.");
      setTelemetryHistory({
        signal,
        label: "Telemetry history",
        readings: [],
      });
      return;
    }

    try {
      setTelemetryHistoryLoading(true);
      setTelemetryHistoryError("");
      setTelemetryHistory({
        signal,
        label:
          signal === "battery_voltage"
            ? "Battery voltage"
            : signal === "mil_status"
            ? "MIL / diagnostic history"
            : signal === "coolant_temp"
            ? "Engine temp"
            : signal === "speed_mph"
            ? "Recorded speeds"
            : "Tachometer",
        readings: [],
      });

      const limit = signal === "speed_mph" ? 200 : 50;
      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(
          selector
        )}/telemetry-readings?signal=${encodeURIComponent(signal)}&limit=${limit}`
      );
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(data?.error || "Failed to load telemetry readings");
      }

      setTelemetryHistory(data);
    } catch (err) {
      setTelemetryHistoryError(err.message || "Failed to load telemetry readings");
    } finally {
      setTelemetryHistoryLoading(false);
    }
  }

  useEffect(() => {
    setBodyNotesText(
      Array.isArray(vehicle.body_notes) ? vehicle.body_notes.join("\n") : ""
    );
    setEditingBodyNotes(false);
    setBodyNotesError("");
  }, [vehicle.id, vehicle.body_notes]);

  useEffect(() => {
    setRegistrationForm({
      license_plate: getFleetLicensePlate(selectedFleetVehicle) || "",
      license_state: getFleetLicenseState(selectedFleetVehicle) || "TX",
      registration_month: getFleetRegistrationMonth(selectedFleetVehicle) ?? "",
      registration_year: getFleetRegistrationYear(selectedFleetVehicle) ?? "",
    });

    setEditingRegistration(false);
    setRegistrationError("");
  }, [
    selectedFleetVehicle?.vin,
    selectedFleetVehicle?.license_state,
    selectedFleetVehicle?.registration_month,
    selectedFleetVehicle?.registration_year,
    selectedFleetVehicle?.license_plate,
  ]);

  useEffect(() => {
    setLockboxPinForm(
      selectedFleetVehicle?.lockbox_pin ||
        selectedFleetVehicle?.lockboxPin ||
        vehicle?.lockbox_pin ||
        ""
    );
    setLockboxPinPublicForm(
      selectedFleetVehicle?.lockbox_pin_public ??
        selectedFleetVehicle?.lockboxPinPublic ??
        vehicle?.lockbox_pin_public ??
        vehicle?.lockboxPinPublic ??
        true
    );
    setEditingLockboxPin(false);
    setLockboxPinError("");
  }, [
    selectedFleetVehicle?.vin,
    selectedFleetVehicle?.lockbox_pin,
    selectedFleetVehicle?.lockboxPin,
    selectedFleetVehicle?.lockbox_pin_public,
    selectedFleetVehicle?.lockboxPinPublic,
    vehicle?.lockbox_pin,
    vehicle?.lockbox_pin_public,
    vehicle?.lockboxPinPublic,
  ]);

  useEffect(() => {
    setBatteryInstalledAtForm(toDateInputValue(vehicle.battery_installed_at));
    setEditingBatteryAge(false);
    setBatteryAgeError("");
  }, [vehicle.battery_installed_at, selectedFleetVehicle?.vin]);

  const groupedInspectionItems = useMemo(() => {
    const items = Array.isArray(vehicle.inspection_items)
      ? vehicle.inspection_items
      : [];

    return {
      safety: items.filter((item) => item.category === "safety"),
      service: items.filter((item) => item.category === "service"),
      major: items.filter(
        (item) =>
          item.category === "major" || item.category === "uncategorized"
      ),
      other: items.filter(
        (item) =>
          !["safety", "service", "major", "uncategorized"].includes(item.category)
      ),
    };
  }, [vehicle.inspection_items]);

  async function handleDeleteMaintenanceEntry(entry) {
    try {
      const vin = inspectionVehicle?.vin || selectedFleetVehicle?.vin;
      if (!vin) throw new Error("No vehicle VIN available for delete.");
      if (!entry?.id) throw new Error("No maintenance event id provided.");

      setSavingInspection(true);

      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(
          vin
        )}/maintenance-events/${entry.id}`,
        { method: "DELETE" }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `Delete failed: HTTP ${res.status}`);
      }

      await loadSelectedVehicleMaintenance();

      setSelectedInspectionItem((current) => {
        if (!current) return current;

        const nextHistory = Array.isArray(current.history)
          ? current.history.filter((historyEntry) => historyEntry?.id !== entry.id)
          : [];

        const nextLastEvent =
          current.lastEvent?.id === entry.id ? nextHistory[0] || null : current.lastEvent;

        return {
          ...current,
          history: nextHistory,
          lastEvent: nextLastEvent,
        };
      });
    } catch (err) {
      console.error("Failed to delete maintenance entry:", err);
      window.alert(err.message || "Could not delete maintenance entry.");
    } finally {
      setSavingInspection(false);
    }
  }

  async function handleSaveBodyNotes() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      setSavingBodyNotes(true);
      setBodyNotesError("");

      const guestVisibleConditionNotes = bodyNotesText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(
          selectedFleetVehicle.vin
        )}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            guest_visible_condition_notes: guestVisibleConditionNotes,
          }),
        }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      await loadSelectedVehicleMaintenance();
      setEditingBodyNotes(false);
    } catch (err) {
      console.error("Failed to save cosmetic notes:", err);
      setBodyNotesError(err.message || "Could not save cosmetic notes.");
    } finally {
      setSavingBodyNotes(false);
    }
  }

  async function handleSaveRegistration() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      setSavingRegistration(true);
      setRegistrationError("");

      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(
          selectedFleetVehicle.vin
        )}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            license_plate: registrationForm.license_plate || null,
            license_state: registrationForm.license_state || null,
            registration_month:
              registrationForm.registration_month === ""
                ? null
                : Number(registrationForm.registration_month),
            registration_year:
              registrationForm.registration_year === ""
                ? null
                : Number(registrationForm.registration_year),
          }),
        }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      setFleetVehicles((prev) =>
        prev.map((item) =>
          String(item.vin || "") === String(selectedFleetVehicle.vin || "")
            ? {
                ...item,
                license_plate: body.license_plate,
                license_state: body.license_state,
                registration_month: body.registration_month,
                registration_year: body.registration_year,
              }
            : item
        )
      );

      setEditingRegistration(false);
    } catch (err) {
      console.error("Failed to save registration:", err);
      setRegistrationError(err.message || "Could not save registration.");
    } finally {
      setSavingRegistration(false);
    }
  }

  async function handleToggleMaintenanceMode() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      const nextInService = selectedFleetVehicle.in_service === false;

      setSavingMaintenanceMode(true);
      setMaintenanceModeError("");

      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(selectedFleetVehicle.vin)}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            in_service: nextInService,
          }),
        }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      setFleetVehicles((prev) =>
        prev.map((item) =>
          String(item.vin || "") === String(selectedFleetVehicle.vin || "")
            ? {
                ...item,
                in_service: body.in_service,
              }
            : item
        )
      );
    } catch (err) {
      console.error("Failed to update maintenance mode:", err);
      setMaintenanceModeError(err.message || "Could not update maintenance mode.");
    } finally {
      setSavingMaintenanceMode(false);
    }
  }

  function handleCancelRegistrationEdit() {
    setRegistrationForm({
      license_plate: getFleetLicensePlate(selectedFleetVehicle),
      license_state: getFleetLicenseState(selectedFleetVehicle),
      registration_month: getFleetRegistrationMonth(selectedFleetVehicle),
      registration_year: getFleetRegistrationYear(selectedFleetVehicle),
    });
    setEditingRegistration(false);
    setRegistrationError("");
  }

  async function handleSaveLockboxPin() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      setSavingLockboxPin(true);
      setLockboxPinError("");

      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(
          selectedFleetVehicle.vin
        )}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            lockbox_pin: lockboxPinForm.trim() || null,
            lockbox_pin_public: lockboxPinPublicForm,
          }),
        }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      setFleetVehicles((prev) =>
        prev.map((item) =>
          String(item.vin || "") === String(selectedFleetVehicle.vin || "")
            ? {
                ...item,
                lockbox_pin: body.lockbox_pin || "",
                lockbox_pin_public: body.lockbox_pin_public !== false,
                lockboxPinPublic: body.lockbox_pin_public !== false,
              }
            : item
        )
      );

      setMaintenanceSummary((prev) =>
        prev
          ? {
              ...prev,
              vehicle: {
                ...(prev.vehicle || {}),
                lockbox_pin: body.lockbox_pin || null,
                lockboxPin: body.lockbox_pin || null,
                lockbox_pin_public: body.lockbox_pin_public !== false,
                lockboxPinPublic: body.lockbox_pin_public !== false,
              },
            }
          : prev
      );

      setEditingLockboxPin(false);
    } catch (err) {
      console.error("Failed to save lockbox PIN:", err);
      setLockboxPinError(err.message || "Could not save lockbox PIN.");
    } finally {
      setSavingLockboxPin(false);
    }
  }

  async function handleSaveBatteryAge() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      setSavingBatteryAge(true);
      setBatteryAgeError("");

      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(selectedFleetVehicle.vin)}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            battery_installed_at: batteryInstalledAtForm || null,
          }),
        }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      setFleetVehicles((prev) =>
        prev.map((item) =>
          String(item.vin || "") === String(selectedFleetVehicle.vin || "")
            ? {
                ...item,
                battery_installed_at: body.battery_installed_at || null,
                batteryInstalledAt: body.battery_installed_at || null,
              }
            : item
        )
      );

      setMaintenanceSummary((prev) =>
        prev
          ? {
              ...prev,
              vehicle: {
                ...(prev.vehicle || {}),
                battery_installed_at: body.battery_installed_at || null,
                batteryInstalledAt: body.battery_installed_at || null,
              },
            }
          : prev
      );

      await loadSelectedVehicleMaintenance();
      setEditingBatteryAge(false);
    } catch (err) {
      console.error("Failed to save battery install date:", err);
      setBatteryAgeError(err.message || "Could not save battery install date.");
    } finally {
      setSavingBatteryAge(false);
    }
  }

  function resetCustomRuleForm() {
    setCustomRuleForm({
      title: "",
      category: "service",
      intervalMiles: "",
      intervalDays: "",
      dueSoonMiles: "500",
      dueSoonDays: "14",
      blocksRentalWhenOverdue: false,
      blocksGuestExportWhenOverdue: false,
      requiresPassResult: false,
      saveAsTemplate: false,
    });
    setCustomRuleError("");
  }

  function resetTodoForm() {
    setTodoForm({
      needsParts: false,
      title: "",
      description: "",
      priority: "medium",
      estimatedLaborHours: "",
      blocksRental: false,
      blocksGuestExport: false,
    });
    setTodoError("");
  }

  async function handleSaveCustomRule() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      if (!String(customRuleForm.title || "").trim()) {
        throw new Error("Give the maintenance item a title.");
      }

      if (!customRuleForm.intervalMiles && !customRuleForm.intervalDays) {
        throw new Error("Set a mileage interval or a day interval.");
      }

      setSavingCustomRule(true);
      setCustomRuleError("");

      const endpoint = customRuleForm.saveAsTemplate
        ? "/api/maintenance-rule-templates"
        : `/api/vehicles/${encodeURIComponent(
            selectedFleetVehicle.vin
          )}/maintenance-rules`;

      const res = await fetch(
        endpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            title: customRuleForm.title,
            category: customRuleForm.category,
            intervalMiles:
              customRuleForm.intervalMiles === ""
                ? null
                : Number(customRuleForm.intervalMiles),
            intervalDays:
              customRuleForm.intervalDays === ""
                ? null
                : Number(customRuleForm.intervalDays),
            dueSoonMiles:
              customRuleForm.dueSoonMiles === ""
                ? 0
                : Number(customRuleForm.dueSoonMiles),
            dueSoonDays:
              customRuleForm.dueSoonDays === ""
                ? 0
                : Number(customRuleForm.dueSoonDays),
            blocksRentalWhenOverdue: customRuleForm.blocksRentalWhenOverdue,
            blocksGuestExportWhenOverdue:
              customRuleForm.blocksGuestExportWhenOverdue,
            requiresPassResult: customRuleForm.requiresPassResult,
          }),
        }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      await loadSelectedVehicleMaintenance();
      if (customRuleForm.saveAsTemplate) {
        await loadMaintenanceTemplates();
      }
      resetCustomRuleForm();
      setAddingCustomRule(false);
    } catch (err) {
      console.error("Failed to create maintenance rule:", err);
      setCustomRuleError(err.message || "Could not create maintenance rule.");
    } finally {
      setSavingCustomRule(false);
    }
  }

  async function handleSaveTodo() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      if (!String(todoForm.title || "").trim()) {
        throw new Error("Give the to-do a title.");
      }

      setSavingTodo(true);
      setTodoError("");

      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(
          selectedFleetVehicle.vin
        )}/maintenance-tasks`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            title: todoForm.title,
            needsParts: todoForm.needsParts,
            description: todoForm.description,
            priority: todoForm.priority,
            blocksRental: todoForm.blocksRental,
            blocksGuestExport: todoForm.blocksGuestExport,
            estimatedLaborHours:
              todoForm.estimatedLaborHours === ""
                ? null
                : Number(todoForm.estimatedLaborHours),
            source: "manual",
            reportedBy: "owner",
          }),
        }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      await loadSelectedVehicleMaintenance();
      notifyMaintenanceTasksUpdated({
        vin: selectedFleetVehicle.vin,
        task: body?.task || null,
        source: "manual_todo",
      });
      resetTodoForm();
      setAddingTodo(false);
    } catch (err) {
      console.error("Failed to create maintenance to-do:", err);
      setAddingTodo(true);
      setTodoError(err.message || "Could not create maintenance to-do.");
    } finally {
      setSavingTodo(false);
    }
  }

  async function handleToggleTripEligibility() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      const nextTripEligible = selectedFleetVehicle.trip_eligible === false;

      setSavingMaintenanceMode(true);
      setMaintenanceModeError("");

      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(selectedFleetVehicle.vin)}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            trip_eligible: nextTripEligible,
          }),
        }
      );

      const body = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      setFleetVehicles((prev) =>
        prev.map((item) =>
          String(item.vin || "") === String(selectedFleetVehicle.vin || "")
            ? {
                ...item,
                trip_eligible: body.trip_eligible !== false,
              }
            : item
        )
      );
    } catch (err) {
      console.error("Failed to update trip eligibility:", err);
      setMaintenanceModeError(err.message || "Could not update trip eligibility.");
    } finally {
      setSavingMaintenanceMode(false);
    }
  }

  async function handleSaveOdometerReading() {
    try {
      if (!selectedFleetVehicle?.vin) {
        throw new Error("No selected vehicle VIN available.");
      }

      const odometerMiles = Number(odometerForm.odometerMiles);
      if (!Number.isFinite(odometerMiles) || odometerMiles < 0) {
        throw new Error("Enter a valid odometer reading.");
      }

      if (odometerForm.isCorrection && !odometerForm.note.trim()) {
        throw new Error("Corrections require a note.");
      }

      setSavingOdometer(true);
      setOdometerError("");

      const res = await fetch(
        `/api/admin/vehicles/${encodeURIComponent(
          selectedFleetVehicle.vin
        )}/odometer`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            odometerMiles,
            note: odometerForm.note.trim() || null,
            isCorrection: odometerForm.isCorrection,
            source: "manual",
          }),
        }
      );

      const body = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }

      if (body?.summary) setMaintenanceSummary(body.summary);
      notifyMaintenanceTasksUpdated({
        vehicleVin: selectedFleetVehicle.vin,
        source: "odometer_reading",
      });
    } catch (err) {
      console.error("Failed to save odometer reading:", err);
      setOdometerError(err.message || "Could not save odometer reading.");
    } finally {
      setSavingOdometer(false);
    }
  }

  function handleOpenInspectionItem(item) {
    setSelectedInspectionItem(item);
    setInspectionVehicle({
      nickname: vehicle.nickname || "Unknown vehicle",
      year: vehicle.year || "—",
      make: vehicle.make || "",
      model: vehicle.model || "",
      vin: vehicle.vin || null,
      currentOdometerMiles:
        maintenanceSummary?.currentOdometerMiles ??
        selectedFleetVehicle?.telemetry?.odometer ??
        null,
      currentOdometerSource:
        maintenanceSummary?.currentOdometerSource ??
        (selectedFleetVehicle?.telemetry?.odometer != null ? "telemetry" : null),
      exteriorAirTempF:
        selectedFleetVehicle?.telemetry?.environment?.exterior_air_temp ??
        null,
    });
    setInspectionDrawerOpen(true);
  }

  async function handleOpenFleetInspection(vin, ruleCode) {
    if (!vin || !ruleCode) {
      window.alert("Unable to open inspection — missing vehicle or rule code.");
      return;
    }

    try {
      const res = await fetch(
        `/api/vehicles/${encodeURIComponent(
          vin
        )}/maintenance-summary`
      );

      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        throw new Error(errBody?.error || `HTTP ${res.status}`);
      }

      const summary = await res.json();
      const history = buildInspectionHistoryMap(summary);
      const rule = (
        Array.isArray(summary?.ruleStatuses) ? summary.ruleStatuses : []
      ).find((r) => String(r.ruleCode) === String(ruleCode));

      if (!rule) {
        window.alert(
          `No inspection record found for rule ${ruleCode} on vehicle ${vin}.`
        );
        return;
      }

      const item = mapRuleStatusToInspectionItem(rule, history);
      setSelectedInspectionItem(item);
      setInspectionVehicle({
        nickname:
          summary?.vehicle?.nickname || summary?.vehicle?.vin || "Unknown vehicle",
        year: summary?.vehicle?.year || "—",
        make: summary?.vehicle?.make || "",
        model: summary?.vehicle?.model || "",
        vin: summary?.vehicle?.vin || vin,
        currentOdometerMiles:
          summary?.currentOdometerMiles ??
          summary?.vehicle?.currentOdometerMiles ??
          null,
        currentOdometerSource:
          summary?.currentOdometerSource ??
          summary?.vehicle?.currentOdometerSource ??
          null,
        exteriorAirTempF: null,
      });
      setInspectionDrawerOpen(true);
    } catch (err) {
      console.error("Failed to open fleet inspection:", err);
      window.alert(err.message || "Could not open inspection.");
    }
  }

  function handleCloseInspectionDrawer() {
    if (savingInspection) return;
    setInspectionDrawerOpen(false);
    setSelectedInspectionItem(null);
    setInspectionVehicle(null);
  }

  async function handleSaveInspectionItem(payload) {
    try {
      const vin = inspectionVehicle?.vin || selectedFleetVehicle?.vin;
      if (!vin) {
        throw new Error("Selected vehicle is not available in the live fleet feed.");
      }

      setSavingInspection(true);

      const saveRes = await fetch(
        `/api/vehicles/${encodeURIComponent(
          vin
        )}/maintenance-events`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ruleId: payload.ruleId,
            ruleCode: payload.ruleCode,
            performedAt: payload.performedAt,
            odometerMiles: payload.odometerMiles,
            result: payload.result,
            notes: payload.notes,
            data: payload.data,
            performedBy: payload.performedBy,
            source: payload.source,
          }),
        }
      );

      if (!saveRes.ok) {
        const errorBody = await saveRes.json().catch(() => null);
        throw new Error(errorBody?.error || `Save failed: HTTP ${saveRes.status}`);
      }

      await saveRes.json();
      await loadSelectedVehicleMaintenance();
      notifyMaintenanceTasksUpdated({
        vehicleVin: vin,
        ruleCode: payload.ruleCode,
        source: "inspection_event",
      });
      handleCloseInspectionDrawer();
    } catch (err) {
      console.error("Failed to save inspection item:", err);
      window.alert(err.message || "Could not save inspection item.");
    } finally {
      setSavingInspection(false);
    }
  }

  async function handleExportPng() {
    if (!cardRef.current || exporting) return;

    try {
      setExporting(true);

      const dataUrl = await toPng(cardRef.current, {
        cacheBust: true,
        pixelRatio: 2,
        backgroundColor: "#ffffff",
      });

      const link = document.createElement("a");
      link.download = buildExportFileName(vehicle, "Inspection");
      link.href = dataUrl;
      link.click();
    } catch (err) {
      console.error("PNG export failed:", err);
      window.alert("Could not export PNG.");
    } finally {
      setExporting(false);
    }
  }

  async function handleExportPreflight() {
    if (!preflightRef.current || exporting) return;

    try {
      setExporting(true);

      const dataUrl = await toPng(preflightRef.current, {
        cacheBust: true,
        pixelRatio: 2,
        backgroundColor: "#ffffff",
      });

      const link = document.createElement("a");
      link.download = buildExportFileName(vehicle, "Service");
      link.href = dataUrl;
      link.click();
    } catch (err) {
      console.error("Preflight export failed:", err);
      window.alert("Could not export prep card.");
    } finally {
      setExporting(false);
    }
  }

  function handlePrintElement(element, title) {
    try {
      openPrintDialogForElement(element, title);
    } catch (err) {
      console.error("Print dialog failed:", err);
      window.alert(err.message || "Could not open print dialog.");
    }
  }

  function handlePrintInspectionReport() {
    handlePrintElement(
      cardRef.current,
      `${vehicle.nickname || "Vehicle"} inspection report`
    );
  }

  function handlePrintPreflight() {
    handlePrintElement(
      preflightRef.current,
      `${vehicle.nickname || "Vehicle"} prep card`
    );
  }

  return (
    <section className="panel messages-panel fleet-maintenance-panel">
      <div className="panel-header">
        <h2>Fleet Maintenance</h2>
        <span>inspection snapshot</span>
      </div>

      <div className="panel-subbar">
        <div className="chip search">{vehicle.nickname}</div>
        <div className="chip">
          {fleetLoading
            ? "Loading fleet"
            : loading
            ? "Loading live summary"
            : vehicle.overall_status === "pass"
            ? "Guest-ready"
            : "Needs review"}
        </div>
      </div>

      <div className="message-list">
        {isFleetPlanningMode ? (
          fleetPlanningLoading && fleetPlanningCards.length === 0 ? (
            <div className="fleet-planning-loading detail-card">
              <div className="detail-label">Fleet planning</div>
              <div className="detail-value">Loading fleet planning cards…</div>
            </div>
          ) : fleetPlanningError ? (
            <div className="fleet-planning-error detail-card">
              <div className="detail-label">Fleet planning</div>
              <div className="detail-value">{fleetPlanningError}</div>
            </div>
          ) : fleetPlanningCards.length === 0 ? (
            <div className="fleet-planning-empty detail-card">
              <div className="detail-label">Fleet planning</div>
              <div className="detail-value">
                No open maintenance items across the fleet.
              </div>
            </div>
          ) : (
            <>
              <div className="maintenance-queue-date-list fleet-planning-queue">
                {fleetPlanningGroups.map((dateGroup) => (
                  <section key={dateGroup.key} className="maintenance-queue-date-group">
                    <div className="maintenance-queue-date-title">{dateGroup.label}</div>

                    {dateGroup.vehicles.map((card) => (
                      <div key={card.id} className="maintenance-queue-vehicle-group">
                        <div className="maintenance-queue-vehicle-title">
                          <span>{card.nickname}</span>
                          <small>{card.nextOffTrip || "Available now"}</small>
                        </div>

                        <ul className="maintenance-queue-task-list">
                          {card.items.map((it) => (
                            <li key={it.id || it.title} className="maintenance-queue-task">
                              <button
                                type="button"
                                className="maintenance-queue-task-button"
                                onClick={() =>
                                  it.linkedRuleCode
                                    ? handleOpenFleetInspection(card.vin, it.linkedRuleCode)
                                    : window.alert(
                                        "This task is not linked to a specific inspection rule yet."
                                      )
                                }
                              >
                                <span>{it.title}</span>
                                <small>
                                  {getNextIntervalDueText(
                                    it,
                                    card.currentOdometerMiles
                                  )}
                                </small>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </section>
                ))}
              </div>

              {/* Legacy compact card grid kept out of the rendered queue.
            <div className="fleet-planning-grid">
              {fleetPlanningCards.map((card) => (
                <article
                  key={card.id}
                  className="fleet-planning-card message fleet-maintenance-card"
                >
                  <div className="message-head">
                    <div>
                      <div className="message-title">
                        {card.nickname} • {card.year} {card.make} {card.model}
                      </div>
                      <div className="message-sub">
                        VIN {card.vin || "Unknown"}
                      </div>
                    </div>

                    <div className="fleet-maintenance-badge fleet-maintenance-badge--attention">
                      {card.blockingCount > 0
                        ? `${card.blockingCount} blocking`
                        : `${card.totalOpenItems} open`}
                    </div>
                  </div>

                  <div className="fleet-maintenance-meta">
                    <div className="fleet-maintenance-meta-item">
                      <span className="fleet-maintenance-meta-label">
                        Next available
                      </span>
                      <span className="fleet-maintenance-meta-value">
                        {card.nextOffTrip || "Available now"}
                      </span>
                    </div>

                    <div className="fleet-maintenance-meta-item">
                      <span className="fleet-maintenance-meta-label">
                        Open items
                      </span>
                      <span className="fleet-maintenance-meta-value">
                        {card.totalOpenItems}
                      </span>
                    </div>
                  </div>

                  <div className="fleet-maintenance-inspections">
                    <div className="fleet-maintenance-section-title">
                      Top items
                    </div>
                    <div className="fleet-maintenance-grid">
                      {Array.isArray(card.topItems) && card.topItems.length ? (
                        card.topItems.map((it) => (
                          <button
                            key={it.id || it.title}
                            type="button"
                            className="fleet-maintenance-grid-item fleet-maintenance-grid-item--attention"
                            onClick={() =>
                              it.linkedRuleCode
                                ? handleOpenFleetInspection(card.vin, it.linkedRuleCode)
                                : window.alert(
                                    "This task is not linked to a specific inspection rule yet."
                                  )
                            }
                          >
                            <div className="fleet-maintenance-grid-head">
                              <span>{it.title}</span>
                            </div>
                            <div className="fleet-maintenance-grid-value">
                              {it.notes || ""}
                            </div>
                            <div className="fleet-maintenance-card-ticker">
                              {getNextIntervalDueText(
                                it,
                                card.currentOdometerMiles
                              )}
                            </div>
                          </button>
                        ))
                      ) : (
                        <div className="fleet-maintenance-note">
                          No notable items.
                        </div>
                      )}
                    </div>
                  </div>
                </article>
              ))}
            </div>
              */}
            </>
          )
        ) : (
          <>
            <article className="message fleet-maintenance-card">
              <div className="message-head">
                <div>
                  <div className="message-title">{title}</div>
                  <div className="message-sub">
                    VIN {vehicle.vin || "Unknown"} • Plate{" "}
                    {vehicle.license_plate || vehicle.plate || "—"}
                  </div>

                  <div className="message-sub">
                    Odometer {formatMiles(vehicle.currentOdometerMiles)} • Next
                    maint due {vehicle.next_service_due?.text || "Unknown"}
                  </div>

                  {vehicle.rockauto_url ? (
                    <div className="message-actions">
                      <a
                        className="message-action"
                        href={vehicle.rockauto_url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        RockAuto parts
                      </a>
                    </div>
                  ) : null}

                  <div className="message-actions">
                    <button
                      type="button"
                      className="message-action"
                      disabled={!selectedFleetVehicle?.vin || savingMaintenanceMode}
                      onClick={handleToggleMaintenanceMode}
                    >
                      {savingMaintenanceMode
                        ? "Saving..."
                        : maintenanceModeEnabled
                        ? "End maintenance mode"
                        : "Start maintenance mode"}
                    </button>
                    <button
                      type="button"
                      className="message-action"
                      disabled={!selectedFleetVehicle?.vin || savingMaintenanceMode}
                      onClick={handleToggleTripEligibility}
                    >
                      {savingMaintenanceMode
                        ? "Saving..."
                        : supportVehicleEnabled
                        ? "Mark trip eligible"
                        : "Mark support vehicle"}
                    </button>
                  </div>

                  {maintenanceModeError ? (
                    <div className="fleet-maintenance-note fleet-maintenance-note--error">
                      {maintenanceModeError}
                    </div>
                  ) : null}
                </div>

                <div
                  className={`fleet-maintenance-badge fleet-maintenance-badge--${vehicle.overall_status}`}
                >
                  {loading
                    ? "Loading…"
                    : maintenanceModeEnabled
                    ? "Maintenance mode"
                    : supportVehicleEnabled
                    ? "Support vehicle"
                    : vehicle.overall_status === "pass"
                    ? "Guest-ready"
                    : "Needs review"}
                </div>
              </div>

              <div className="fleet-maintenance-meta">
                <div className="fleet-maintenance-meta-item fleet-maintenance-meta-item--registration">
                  <div className="fleet-maintenance-meta-row">
                    <span className="fleet-maintenance-meta-label">
                      Registration
                    </span>

                    {!editingRegistration ? (
                      <button
                        type="button"
                        className="fleet-maintenance-inline-action fleet-maintenance-action-button"
                        onClick={() => setEditingRegistration(true)}
                        disabled={!selectedFleetVehicle?.vin}
                      >
                        Edit
                      </button>
                    ) : null}
                  </div>

                  {!editingRegistration ? (
                    <div className="fleet-maintenance-registration-readonly">
                      <span className="fleet-maintenance-meta-value">
                        {vehicle.registration_expires}
                      </span>
                      <span className="fleet-maintenance-registration-subvalue">
                        {vehicle.license_state || "TX"} •{" "}
                        {vehicle.license_plate || vehicle.plate || "—"}
                      </span>
                    </div>
                  ) : (
                    <div className="fleet-maintenance-registration-editor">
                      <div className="fleet-maintenance-registration-grid">
                        <label>
                          <span>Plate</span>
                          <input
                            value={registrationForm.license_plate}
                            onChange={(e) =>
                              setRegistrationForm((prev) => ({
                                ...prev,
                                license_plate: e.target.value.toUpperCase(),
                              }))
                            }
                            placeholder="ABC1234"
                          />
                        </label>

                        <label>
                          <span>State</span>
                          <input
                            value={registrationForm.license_state}
                            maxLength={2}
                            onChange={(e) =>
                              setRegistrationForm((prev) => ({
                                ...prev,
                                license_state: e.target.value.toUpperCase(),
                              }))
                            }
                            placeholder="TX"
                          />
                        </label>

                        <label>
                          <span>Month</span>
                          <select
                            value={registrationForm.registration_month}
                            onChange={(e) =>
                              setRegistrationForm((prev) => ({
                                ...prev,
                                registration_month: e.target.value,
                              }))
                            }
                          >
                            <option value="">Month</option>
                            {Array.from({ length: 12 }, (_, index) => {
                              const month = index + 1;
                              return (
                                <option key={month} value={month}>
                                  {String(month).padStart(2, "0")}
                                </option>
                              );
                            })}
                          </select>
                        </label>

                        <label>
                          <span>Year</span>
                          <select
                            value={registrationForm.registration_year}
                            onChange={(e) =>
                              setRegistrationForm((prev) => ({
                                ...prev,
                                registration_year: e.target.value,
                              }))
                            }
                          >
                            <option value="">Year</option>
                            {Array.from({ length: 7 }, (_, index) => {
                              const year = new Date().getFullYear() - 1 + index;
                              return (
                                <option key={year} value={year}>
                                  {year}
                                </option>
                              );
                            })}
                          </select>
                        </label>
                      </div>

                      {registrationError ? (
                        <div className="fleet-maintenance-note fleet-maintenance-note--error">
                          {registrationError}
                        </div>
                      ) : null}

                      <div className="fleet-maintenance-registration-actions">
                        <button
                          type="button"
                          className="fleet-maintenance-action-button"
                          onClick={handleCancelRegistrationEdit}
                          disabled={savingRegistration}
                        >
                          Cancel
                        </button>

                        <button
                          type="button"
                          className="fleet-maintenance-action-button fleet-maintenance-action-button--primary"
                          onClick={handleSaveRegistration}
                          disabled={savingRegistration}
                        >
                          {savingRegistration ? "Saving…" : "Save"}
                        </button>
                      </div>
                    </div>
                  )}

                {showGuestFacingPresentment ? (
                  <div className="fleet-maintenance-registration-section">
                    <div className="fleet-maintenance-meta-row">
                      <span className="fleet-maintenance-meta-label">
                        Lockbox PIN
                      </span>

                      {!editingLockboxPin ? (
                        <button
                          type="button"
                          className="fleet-maintenance-inline-action fleet-maintenance-action-button"
                          onClick={() => setEditingLockboxPin(true)}
                          disabled={!selectedFleetVehicle?.vin}
                        >
                          Edit
                        </button>
                      ) : null}
                    </div>

                  {!editingLockboxPin ? (
                    <div className="fleet-maintenance-registration-readonly">
                      <span className="fleet-maintenance-meta-value">
                        {vehicle.lockbox_pin || "Not set"}
                      </span>
                      <span className="fleet-maintenance-registration-subvalue">
                        {vehicle.lockbox_pin_public === false
                          ? "Hidden from guest printout"
                          : "Published on guest printout"}
                      </span>
                    </div>
                  ) : (
                    <div className="fleet-maintenance-registration-editor">
                      <div className="fleet-maintenance-registration-grid">
                        <label>
                          <span>PIN</span>
                          <input
                            value={lockboxPinForm}
                            onChange={(e) => setLockboxPinForm(e.target.value)}
                            placeholder="1234"
                            disabled={savingLockboxPin}
                          />
                        </label>
                        <div className="fleet-maintenance-form-field">
                          <span>Guest printout</span>
                          <label className="fleet-maintenance-checkbox-row">
                            <input
                              type="checkbox"
                              checked={lockboxPinPublicForm}
                              onChange={(e) =>
                                setLockboxPinPublicForm(e.target.checked)
                              }
                              disabled={savingLockboxPin}
                            />
                            <span>Publish PIN</span>
                          </label>
                        </div>
                      </div>

                      {lockboxPinError ? (
                        <div className="fleet-maintenance-note fleet-maintenance-note--error">
                          {lockboxPinError}
                        </div>
                      ) : null}

                      <div className="fleet-maintenance-registration-actions">
                        <button
                          type="button"
                          className="fleet-maintenance-action-button"
                          onClick={() => {
                            setLockboxPinForm(vehicle.lockbox_pin || "");
                            setLockboxPinPublicForm(
                              vehicle.lockbox_pin_public !== false
                            );
                            setEditingLockboxPin(false);
                            setLockboxPinError("");
                          }}
                          disabled={savingLockboxPin}
                        >
                          Cancel
                        </button>

                        <button
                          type="button"
                          className="fleet-maintenance-action-button fleet-maintenance-action-button--primary"
                          onClick={handleSaveLockboxPin}
                          disabled={savingLockboxPin}
                        >
                          {savingLockboxPin ? "Savingâ€¦" : "Save"}
                        </button>
                      </div>
                    </div>
                  )}
                  </div>
                ) : null}

                <div className="fleet-maintenance-registration-section">
                  <span className="fleet-maintenance-meta-label">
                    Recall & body
                  </span>
                  <span className="fleet-maintenance-meta-value">
                    No open recalls
                  </span>
                  <span className="fleet-maintenance-registration-subvalue">
                    Body: {vehicle.body_condition || "unknown"}.{" "}
                    {formatCountLabel(vehicle.body_note_count, "note")}
                  </span>
                </div>
                </div>

                <div className="fleet-maintenance-meta-item fleet-maintenance-meta-item--registration">
                  <div className="fleet-maintenance-meta-row">
                    <span className="fleet-maintenance-meta-label">
                      Fleet history
                    </span>
                  </div>

                  <div className="fleet-maintenance-registration-readonly">
                    <span className="fleet-maintenance-meta-value">
                      Onboarded {formatOnboardingDate(vehicle.onboarding_date)}
                    </span>
                    <span className="fleet-maintenance-registration-subvalue">
                      {vehicle.onboarding_date_source === "first_trip"
                        ? "from first trip"
                        : vehicle.onboarding_date
                        ? "vehicle profile"
                        : "set in vehicle settings"}
                    </span>
                    <span className="fleet-maintenance-registration-subvalue">
                      Start odometer:{" "}
                      {formatMiles(vehicle.onboardingOdometerMiles)}
                    </span>
                    <span className="fleet-maintenance-registration-subvalue">
                      Turo miles: {formatMiles(vehicle.totalTuroMiles)} from{" "}
                      {formatCountLabel(
                        vehicle.countedTuroMileageTrips,
                        "trip"
                      )}
                    </span>
                  </div>

                  <div className="fleet-maintenance-registration-editor">
                    <div className="fleet-maintenance-registration-grid">
                      <label>
                        <span>Current odometer{maintenanceSummary?.currentOdometerSource === "active_trip_estimate" ? " (GPS estimate)" : ""}</span>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={odometerForm.odometerMiles}
                          onChange={(e) =>
                            setOdometerForm((prev) => ({
                              ...prev,
                              odometerMiles: e.target.value,
                            }))
                          }
                          placeholder="Miles"
                        />
                      </label>

                      <label>
                        <span>Note</span>
                        <input
                          value={odometerForm.note}
                          onChange={(e) =>
                            setOdometerForm((prev) => ({
                              ...prev,
                              note: e.target.value,
                            }))
                          }
                          placeholder="Optional unless correction"
                        />
                      </label>
                    </div>

                    <label className="fleet-maintenance-checkbox-row">
                      <input
                        type="checkbox"
                        checked={odometerForm.isCorrection}
                        onChange={(e) =>
                          setOdometerForm((prev) => ({
                            ...prev,
                            isCorrection: e.target.checked,
                          }))
                        }
                      />
                      <span>Correction</span>
                    </label>

                    {odometerError ? (
                      <div className="fleet-maintenance-note fleet-maintenance-note--error">
                        {odometerError}
                      </div>
                    ) : null}

                    <div className="fleet-maintenance-registration-actions">
                      <button
                        type="button"
                        className="fleet-maintenance-action-button fleet-maintenance-action-button--primary"
                        onClick={handleSaveOdometerReading}
                        disabled={!selectedFleetVehicle?.vin || savingOdometer}
                      >
                        {savingOdometer ? "Saving..." : "Save odometer"}
                      </button>
                    </div>
                  </div>

                  {Array.isArray(maintenanceSummary?.odometerReadings) &&
                  maintenanceSummary.odometerReadings.length ? (
                    <div className="fleet-maintenance-registration-readonly">
                      {maintenanceSummary.odometerReadings.slice(0, 5).map((reading) => (
                        <span
                          key={reading.id}
                          className="fleet-maintenance-registration-subvalue"
                        >
                          {formatMiles(reading.odometerMiles)} on{" "}
                          {formatOdometerRecordedAt(reading.recordedAt)} •{" "}
                          {reading.source || "manual"}
                          {reading.isCorrection ? " • correction" : ""}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div
                  role="button"
                  tabIndex={0}
                  aria-haspopup="dialog"
                  aria-label="Open telematics snapshot"
                  onClick={(event) => {
                    if (event.target.closest("button, a")) return;
                    setTelemetrySnapshotVehicle(selectedFleetVehicle || {
                      id: vehicle.map_vehicle_id, nickname: vehicle.nickname,
                    });
                  }}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget || !["Enter", " "].includes(event.key)) return;
                    event.preventDefault();
                    setTelemetrySnapshotVehicle(selectedFleetVehicle || {
                      id: vehicle.map_vehicle_id, nickname: vehicle.nickname,
                    });
                  }}
                  className={`fleet-maintenance-meta-item fleet-maintenance-telematics fleet-maintenance-telematics--clickable fleet-maintenance-telematics--${
                    vehicle.telematics?.tone || "unknown"
                  }`}
                >
                  <span className="fleet-maintenance-meta-label">
                    Telematics · View snapshot
                  </span>
                  <span className="fleet-maintenance-meta-value">
                    {vehicle.telematics?.sourceLabel || "No telematics source"}
                  </span>
                  <span className="fleet-maintenance-registration-subvalue">
                    Last call-in:{" "}
                    {vehicle.telematics?.lastCallLabel || "No call-in recorded"}
                  </span>
                  {vehicle.telemetry_location ? (
                    <button
                      type="button"
                      className="fleet-maintenance-inline-link"
                      onClick={() =>
                        onOpenVehicleMap?.(
                          vehicle.map_vehicle_id || selectedFleetVehicle?.id
                        )
                      }
                    >
                      Map {vehicle.telemetry_location.label}
                    </button>
                  ) : null}
                </div>

                <div
                  className={`fleet-maintenance-meta-item fleet-maintenance-battery-voltage fleet-maintenance-telematics--${
                    vehicle.battery_voltage_health?.tone || "unknown"
                  }`}
                >
                  <div className="fleet-maintenance-battery-voltage-header">
                    <span className="fleet-maintenance-meta-label">
                      Battery voltage
                    </span>
                    <div className="fleet-maintenance-battery-voltage-tabs">
                      <button
                        type="button"
                        onClick={() => openTelemetryHistory("battery_voltage")}
                      >
                        Readings
                      </button>
                      <button
                        type="button"
                        className={editingBatteryAge ? "is-active" : ""}
                        onClick={() => {
                          setBatteryInstalledAtForm(
                            toDateInputValue(vehicle.battery_installed_at)
                          );
                          setBatteryAgeError("");
                          setEditingBatteryAge((current) => !current);
                        }}
                      >
                        Battery age
                      </button>
                    </div>
                  </div>
                  <span className="fleet-maintenance-battery-voltage-current">
                    {formatBatteryVoltage(
                      vehicle.battery_voltage_health?.currentVoltage
                    )}
                  </span>
                  <span className="fleet-maintenance-registration-subvalue">
                    {vehicle.battery_voltage_health?.status ||
                      "No voltage history"}
                    {vehicle.battery_voltage_health?.currentRecordedAt
                      ? ` - ${formatTelematicsLastCall(
                          vehicle.battery_voltage_health.currentRecordedAt
                        )}`
                      : ""}
                  </span>
                  <span className="fleet-maintenance-registration-subvalue">
                    Battery age {formatBatteryAge(vehicle.battery_installed_at)}
                    {vehicle.battery_installed_at
                      ? ` - installed ${formatBatteryVoltageDate(
                          vehicle.battery_installed_at
                        )}`
                      : ""}
                  </span>
                  {editingBatteryAge ? (
                    <div className="fleet-maintenance-battery-age-editor">
                      <label>
                        <span>Installed date</span>
                        <input
                          type="date"
                          value={batteryInstalledAtForm}
                          onChange={(event) =>
                            setBatteryInstalledAtForm(event.target.value)
                          }
                          disabled={savingBatteryAge}
                        />
                      </label>
                      {batteryAgeError ? (
                        <div className="fleet-maintenance-note fleet-maintenance-note--error">
                          {batteryAgeError}
                        </div>
                      ) : null}
                      <div className="fleet-maintenance-registration-actions">
                        <button
                          type="button"
                          className="fleet-maintenance-action-button"
                          onClick={() => {
                            setBatteryInstalledAtForm(
                              toDateInputValue(vehicle.battery_installed_at)
                            );
                            setEditingBatteryAge(false);
                            setBatteryAgeError("");
                          }}
                          disabled={savingBatteryAge}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="fleet-maintenance-action-button fleet-maintenance-action-button--primary"
                          onClick={handleSaveBatteryAge}
                          disabled={savingBatteryAge}
                        >
                          {savingBatteryAge ? "Saving..." : "Save"}
                        </button>
                      </div>
                    </div>
                  ) : null}
                  <div className="fleet-maintenance-battery-voltage-range">
                    <span>
                      Low{" "}
                      <strong>
                        {formatBatteryVoltage(
                          vehicle.battery_voltage_health?.lowVoltage
                        )}
                      </strong>
                      <small>
                        {formatBatteryVoltageDate(
                          vehicle.battery_voltage_health?.lowRecordedAt
                        )}
                      </small>
                    </span>
                    <span>
                      High{" "}
                      <strong>
                        {formatBatteryVoltage(
                          vehicle.battery_voltage_health?.highVoltage
                        )}
                      </strong>
                      <small>
                        {formatBatteryVoltageDate(
                          vehicle.battery_voltage_health?.highRecordedAt
                        )}
                      </small>
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  className={`fleet-maintenance-meta-item fleet-maintenance-telematics fleet-maintenance-telematics--${
                    vehicle.mil_status?.tone || "unknown"
                  }`}
                  onClick={() => openTelemetryHistory("mil_status")}
                >
                  <span className="fleet-maintenance-meta-label">
                    Diagnostics
                  </span>
                  <span className="fleet-maintenance-meta-value">
                    {vehicle.mil_status?.label || "No MIL reading"}
                  </span>
                  <span className="fleet-maintenance-registration-subvalue">
                    {vehicle.mil_status?.detail || "No diagnostic status reported"}
                    {vehicle.mil_status?.firstReportedAt
                      ? ` - first reported ${formatTelematicsLastCall(
                          vehicle.mil_status.firstReportedAt
                        )}`
                      : ""}
                    {vehicle.mil_status?.lastUpdated
                      ? ` - last seen ${formatTelematicsLastCall(
                          vehicle.mil_status.lastUpdated
                        )}`
                      : ""}
                  </span>
                </button>

                <button
                  type="button"
                  className={`fleet-maintenance-meta-item fleet-maintenance-telematics fleet-maintenance-telematics--${
                    vehicle.engine_temperature?.tone || "unknown"
                  }`}
                  onClick={() => openTelemetryHistory("coolant_temp")}
                >
                  <span className="fleet-maintenance-meta-label">
                    Engine temp
                  </span>
                  <span className="fleet-maintenance-meta-value">
                    {vehicle.engine_temperature?.latestText || "No reading"}
                  </span>
                  <span className="fleet-maintenance-registration-subvalue">
                    {vehicle.engine_temperature?.detail ||
                      "No DIMO engine temp history"}
                  </span>
                </button>

                <button
                  type="button"
                  className={`fleet-maintenance-meta-item fleet-maintenance-telematics fleet-maintenance-telematics--${
                    vehicle.engine_rpm?.tone || "unknown"
                  }`}
                  onClick={() => openTelemetryHistory("engine_rpm")}
                >
                  <span className="fleet-maintenance-meta-label">
                    Tachometer
                  </span>
                  <span className="fleet-maintenance-meta-value">
                    {vehicle.engine_rpm?.latestText || "No reading"}
                  </span>
                  <span className="fleet-maintenance-registration-subvalue">
                    {vehicle.engine_rpm?.detail || "No DIMO tachometer history"}
                  </span>
                </button>

                <button
                  type="button"
                  className={`fleet-maintenance-meta-item fleet-maintenance-telematics fleet-maintenance-telematics--${
                    vehicle.speed_status?.tone || "unknown"
                  }`}
                  onClick={() => openTelemetryHistory("speed_mph")}
                >
                  <span className="fleet-maintenance-meta-label">
                    Recorded speeds
                  </span>
                  <span className="fleet-maintenance-meta-value">
                    {vehicle.speed_status?.latestText || "No reading"}
                  </span>
                  <span className="fleet-maintenance-registration-subvalue">
                    {vehicle.speed_status?.detail || "No speed history"}
                  </span>
                </button>
              </div>

              <div className="fleet-maintenance-inspections">
                <div className="fleet-maintenance-meta-row">
                  <div className="fleet-maintenance-section-title">
                    Current inspection status
                  </div>

                  {!isFleetPlanningMode ? (
                    <div className="fleet-maintenance-inline-actions">
                      <button
                        type="button"
                        className="fleet-maintenance-inline-action fleet-maintenance-action-button"
                        onClick={() => {
                          if (addingCustomRule) {
                            resetCustomRuleForm();
                          }
                          setAddingTodo(false);
                          setAddingCustomRule((current) => !current);
                        }}
                        disabled={!selectedFleetVehicle?.vin || savingCustomRule}
                      >
                        {addingCustomRule ? "Cancel" : "Add interval item"}
                      </button>

                      <button
                        type="button"
                        className="fleet-maintenance-inline-action fleet-maintenance-action-button"
                        onClick={() => {
                          if (addingTodo) {
                            resetTodoForm();
                          }
                          setAddingCustomRule(false);
                          setAddingTodo((current) => !current);
                        }}
                        disabled={!selectedFleetVehicle?.vin || savingTodo}
                      >
                        {addingTodo ? "Cancel" : "Add to-do"}
                      </button>
                    </div>
                  ) : null}
                </div>

                {addingTodo && !isFleetPlanningMode ? (
                  <div className="fleet-maintenance-registration-editor">
                    <div className="fleet-maintenance-registration-grid">
                      <label>
                        <span>To-do</span>
                        <input
                          value={todoForm.title}
                          onChange={(e) =>
                            setTodoForm((prev) => ({
                              ...prev,
                              title: e.target.value,
                            }))
                          }
                          placeholder="Replace broken window switch"
                          disabled={savingTodo}
                        />
                      </label>

                      <label>
                        <span>Priority</span>
                        <select
                          value={todoForm.priority}
                          onChange={(e) =>
                            setTodoForm((prev) => ({
                              ...prev,
                              priority: e.target.value,
                            }))
                          }
                          disabled={savingTodo}
                        >
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                          <option value="urgent">Urgent</option>
                        </select>
                      </label>

                      <label>
                        <span>Labor estimate</span>
                        <input
                          type="number"
                          min="0"
                          step="0.083"
                          value={todoForm.estimatedLaborHours}
                          onChange={(e) =>
                            setTodoForm((prev) => ({
                              ...prev,
                              estimatedLaborHours: e.target.value,
                            }))
                          }
                          placeholder="0.75"
                          disabled={savingTodo}
                        />
                      </label>
                    </div>

                    <label className="fleet-maintenance-notes-field">
                      <span className="fleet-maintenance-notes-label">Notes</span>
                      <textarea
                        className="fleet-maintenance-notes-textarea"
                        rows={3}
                        value={todoForm.description}
                        onChange={(e) =>
                          setTodoForm((prev) => ({
                            ...prev,
                            description: e.target.value,
                          }))
                        }
                        placeholder="Part ordered, install when the car is back."
                        disabled={savingTodo}
                      />
                    </label>

                    <label className="fleet-maintenance-checkbox-row">
                      <input type="checkbox" checked={todoForm.needsParts} disabled={savingTodo}
                        onChange={event => setTodoForm({ ...todoForm, needsParts: event.target.checked })} />
                      Need to order parts
                    </label>

                    <div className="fleet-maintenance-registration-actions">
                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() =>
                          setTodoForm((prev) => ({
                            ...prev,
                            blocksRental: !prev.blocksRental,
                          }))
                        }
                        disabled={savingTodo}
                      >
                        {todoForm.blocksRental ? "Blocks rental" : "Does not block rental"}
                      </button>

                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() =>
                          setTodoForm((prev) => ({
                            ...prev,
                            blocksGuestExport: !prev.blocksGuestExport,
                          }))
                        }
                        disabled={savingTodo}
                      >
                        {todoForm.blocksGuestExport
                          ? "Blocks guest export"
                          : "Does not block guest export"}
                      </button>
                    </div>

                    {todoError ? (
                      <div className="fleet-maintenance-note fleet-maintenance-note--error">
                        {todoError}
                      </div>
                    ) : null}

                    <div className="fleet-maintenance-registration-actions">
                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() => {
                          resetTodoForm();
                          setAddingTodo(false);
                        }}
                        disabled={savingTodo}
                      >
                        Cancel
                      </button>

                      <button
                        type="button"
                        className="fleet-maintenance-action-button fleet-maintenance-action-button--primary"
                        onClick={handleSaveTodo}
                        disabled={savingTodo}
                      >
                        {savingTodo ? "Adding..." : "Add to queue"}
                      </button>
                    </div>
                  </div>
                ) : null}

                {addingCustomRule && !isFleetPlanningMode ? (
                  <div className="fleet-maintenance-registration-editor">
                    <div className="fleet-maintenance-registration-grid">
                      <label>
                        <span>Item</span>
                        <input
                          value={customRuleForm.title}
                          onChange={(e) =>
                            setCustomRuleForm((prev) => ({
                              ...prev,
                              title: e.target.value,
                            }))
                          }
                          placeholder="Automatic transmission flush"
                          disabled={savingCustomRule}
                        />
                      </label>

                      <label>
                        <span>Category</span>
                        <select
                          value={customRuleForm.category}
                          onChange={(e) =>
                            setCustomRuleForm((prev) => ({
                              ...prev,
                              category: e.target.value,
                            }))
                          }
                          disabled={savingCustomRule}
                        >
                          <option value="service">Service</option>
                          <option value="safety">Safety</option>
                          <option value="inspection">Inspection</option>
                          <option value="compliance">Compliance</option>
                          <option value="other">Other</option>
                        </select>
                      </label>

                      <label>
                        <span>Miles</span>
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={customRuleForm.intervalMiles}
                          onChange={(e) =>
                            setCustomRuleForm((prev) => ({
                              ...prev,
                              intervalMiles: e.target.value,
                            }))
                          }
                          placeholder="60000"
                          disabled={savingCustomRule}
                        />
                      </label>

                      <label>
                        <span>Days</span>
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={customRuleForm.intervalDays}
                          onChange={(e) =>
                            setCustomRuleForm((prev) => ({
                              ...prev,
                              intervalDays: e.target.value,
                            }))
                          }
                          placeholder="Optional"
                          disabled={savingCustomRule}
                        />
                      </label>

                      <label>
                        <span>Due soon mi</span>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={customRuleForm.dueSoonMiles}
                          onChange={(e) =>
                            setCustomRuleForm((prev) => ({
                              ...prev,
                              dueSoonMiles: e.target.value,
                            }))
                          }
                          disabled={savingCustomRule}
                        />
                      </label>

                      <label>
                        <span>Due soon days</span>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={customRuleForm.dueSoonDays}
                          onChange={(e) =>
                            setCustomRuleForm((prev) => ({
                              ...prev,
                              dueSoonDays: e.target.value,
                            }))
                          }
                          disabled={savingCustomRule}
                        />
                      </label>
                    </div>

                    <div className="fleet-maintenance-registration-actions">
                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() =>
                          setCustomRuleForm((prev) => ({
                            ...prev,
                            blocksRentalWhenOverdue:
                              !prev.blocksRentalWhenOverdue,
                          }))
                        }
                        disabled={savingCustomRule}
                      >
                        {customRuleForm.blocksRentalWhenOverdue
                          ? "Blocks rental"
                          : "Does not block rental"}
                      </button>

                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() =>
                          setCustomRuleForm((prev) => ({
                            ...prev,
                            blocksGuestExportWhenOverdue:
                              !prev.blocksGuestExportWhenOverdue,
                          }))
                        }
                        disabled={savingCustomRule}
                      >
                        {customRuleForm.blocksGuestExportWhenOverdue
                          ? "Blocks guest export"
                          : "Does not block guest export"}
                      </button>

                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() =>
                          setCustomRuleForm((prev) => ({
                            ...prev,
                            requiresPassResult: !prev.requiresPassResult,
                          }))
                        }
                        disabled={savingCustomRule}
                      >
                        {customRuleForm.requiresPassResult
                          ? "Pass result required"
                          : "Any result allowed"}
                      </button>

                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() =>
                          setCustomRuleForm((prev) => ({
                            ...prev,
                            saveAsTemplate: !prev.saveAsTemplate,
                          }))
                        }
                        disabled={savingCustomRule}
                      >
                        {customRuleForm.saveAsTemplate
                          ? "Fleet template"
                          : "This vehicle only"}
                      </button>
                    </div>

                    <div className="fleet-maintenance-note">
                      Fleet templates:{" "}
                      {templateLoadError
                        ? templateLoadError
                        : maintenanceTemplates.length
                        ? maintenanceTemplates
                            .slice(0, 8)
                            .map((template) => template.title || template.ruleCode)
                            .join(", ")
                        : "No templates found."}
                      {maintenanceTemplates.length > 8
                        ? `, +${maintenanceTemplates.length - 8} more`
                        : ""}
                    </div>

                    {customRuleError ? (
                      <div className="fleet-maintenance-note fleet-maintenance-note--error">
                        {customRuleError}
                      </div>
                    ) : null}

                    <div className="fleet-maintenance-registration-actions">
                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() => {
                          resetCustomRuleForm();
                          setAddingCustomRule(false);
                        }}
                        disabled={savingCustomRule}
                      >
                        Cancel
                      </button>

                      <button
                        type="button"
                        className="fleet-maintenance-action-button fleet-maintenance-action-button--primary"
                        onClick={handleSaveCustomRule}
                        disabled={savingCustomRule}
                      >
                        {savingCustomRule
                          ? "Adding..."
                          : customRuleForm.saveAsTemplate
                          ? "Add fleet template"
                          : "Add maintenance item"}
                      </button>
                    </div>
                  </div>
                ) : null}

                {[
                  ["Safety", groupedInspectionItems.safety],
                  ["Service", groupedInspectionItems.service],
                  [
                    "Major / General Repairs",
                    [
                      ...groupedInspectionItems.major,
                      ...groupedInspectionItems.other,
                    ],
                  ],
                ].map(([sectionTitle, items]) => (
                  <div key={sectionTitle} className="fleet-maintenance-group">
                    <div className="fleet-maintenance-subtitle">
                      {sectionTitle}
                    </div>

                    <div className="fleet-maintenance-grid">
                      {items.length ? (
                        items.map((item) => (
                          <button
                            key={item.ruleId || item.label}
                            type="button"
                            className={`fleet-maintenance-grid-item fleet-maintenance-grid-item--${item.status}`}
                            onClick={() => handleOpenInspectionItem(item)}
                          >
                            <div className="fleet-maintenance-grid-head">
                              <span>{item.label}</span>
                              <span>{getStatusIcon(item.status)}</span>
                            </div>

                            <div className="fleet-maintenance-grid-value">
                              {item.value}
                            </div>

                            {item.ruleCode === "battery_test" ? (
                              <div className="fleet-maintenance-grid-detail">
                                Battery age {formatBatteryAge(vehicle.battery_installed_at)}
                              </div>
                            ) : null}

                            {item.ruleCode === "wiper_replacement" ? (
                              <div className="fleet-maintenance-wiper-sizes">
                                Sizes: {[1, 2, 3]
                                  .map(
                                    (position) =>
                                      item.lastEvent?.data?.[
                                        `wiper_size_${position}_inches`
                                      ]
                                  )
                                  .map((size) =>
                                    size != null && size !== "" ? `${size}\"` : "—"
                                  )
                                  .join(" / ")}
                              </div>
                            ) : null}

                            <div
                              className={getRuleCountdownClass(
                                item,
                                vehicle.currentOdometerMiles
                              )}
                            >
                              {getNextIntervalDueText(
                                item,
                                vehicle.currentOdometerMiles
                              )}
                            </div>

                            <div className="fleet-maintenance-grid-status">
                              {getStatusLabel(item.status)}
                            </div>
                          </button>
                        ))
                      ) : (
                        <div className="fleet-maintenance-note">
                          No items in this section.
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div className="fleet-maintenance-condition">
                <div className="fleet-maintenance-section-title">
                  Known cosmetic condition
                </div>

                {!editingBodyNotes ? (
                  <>
                    <ul className="fleet-maintenance-list">
                      {vehicle.body_notes.map((note, index) => {
                        const text =
                          typeof note === "string"
                            ? note
                            : String(note?.description || note?.title || "").trim();

                        return <li key={`${index}-${text}`}>{text}</li>;
                      })}
                    </ul>

                    <div className="fleet-maintenance-note">
                      These items are documented and not the responsibility of
                      the current guest.
                    </div>

                    <div className="fleet-maintenance-registration-actions">
                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() => setEditingBodyNotes(true)}
                        disabled={!selectedFleetVehicle?.vin}
                      >
                        Edit notes
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="fleet-maintenance-notes-editor">
                    <label className="fleet-maintenance-notes-field">
                      <span className="fleet-maintenance-notes-label">
                        One note per line
                      </span>
                      <textarea
                        className="fleet-maintenance-notes-textarea"
                        rows={6}
                        value={bodyNotesText}
                        onChange={(e) => setBodyNotesText(e.target.value)}
                        placeholder={
                          "Small scuff on rear bumper\nRock chip on hood\nScratch on right rear door"
                        }
                      />
                    </label>

                    {bodyNotesError ? (
                      <div className="fleet-maintenance-note fleet-maintenance-note--error">
                        {bodyNotesError}
                      </div>
                    ) : null}

                    <div className="fleet-maintenance-registration-actions">
                      <button
                        type="button"
                        className="fleet-maintenance-action-button"
                        onClick={() => {
                          setBodyNotesText(
                            Array.isArray(vehicle.body_notes)
                              ? vehicle.body_notes.join("\n")
                              : ""
                          );
                          setEditingBodyNotes(false);
                          setBodyNotesError("");
                        }}
                        disabled={savingBodyNotes}
                      >
                        Cancel
                      </button>

                      <button
                        type="button"
                        className="fleet-maintenance-action-button fleet-maintenance-action-button--primary"
                        onClick={handleSaveBodyNotes}
                        disabled={savingBodyNotes}
                      >
                        {savingBodyNotes ? "Saving…" : "Save notes"}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {!isFleetPlanningMode && showGuestFacingPresentment ? (
                <div className="message-actions fleet-maintenance-actions">
                  <button
                    type="button"
                    className="message-action"
                    onClick={handleExportPng}
                    disabled={exporting}
                  >
                    {exporting ? "Exporting…" : "Export inspection report"}
                  </button>

                  <button
                    type="button"
                    className="message-action"
                    onClick={handlePrintInspectionReport}
                    disabled={exporting}
                  >
                    Print inspection report
                  </button>

                  <button
                    type="button"
                    className="message-action"
                    onClick={handleExportPreflight}
                    disabled={exporting}
                  >
                    Export prep card
                  </button>

                  <button
                    type="button"
                    className="message-action"
                    onClick={handlePrintPreflight}
                    disabled={exporting}
                  >
                    Print prep card
                  </button>
                </div>
              ) : null}
            </article>

            {!isFleetPlanningMode && showGuestFacingPresentment ? (
              <div className="fleet-export-preview">
                <div className="fleet-maintenance-section-title">
                  Guest snapshot preview
                </div>
                <GuestSafetySnapshotCard
                  vehicle={vehicle}
                  cardRef={cardRef}
                  guestName={guestSnapshotTrip?.guest_name || ""}
                />
              </div>
            ) : null}

            {showGuestFacingPresentment ? (
              <div className="fleet-export-hidden">
                <PreflightCard
                  vehicle={vehicle}
                  windowLabel={preflightData.windowLabel}
                  dueItems={preflightData.dueItems}
                  cardRef={preflightRef}
                />
              </div>
            ) : null}
          </>
        )}
      </div>

      <InspectionItemDrawer
        open={inspectionDrawerOpen}
        item={selectedInspectionItem}
        vehicle={inspectionVehicle}
        onClose={handleCloseInspectionDrawer}
        onSave={handleSaveInspectionItem}
        onDeleteHistoryEntry={handleDeleteMaintenanceEntry}
        saving={savingInspection}
      />

      {telemetryHistory ? (
        <div
          className="fleet-maintenance-telemetry-history-backdrop"
          role="presentation"
          onClick={() => {
            setTelemetryHistory(null);
            setTelemetryHistoryError("");
          }}
        >
          <section
            className="fleet-maintenance-telemetry-history"
            role="dialog"
            aria-modal="true"
            aria-label={`${telemetryHistory.label || "Telemetry"} history`}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="fleet-maintenance-telemetry-history-head">
              <div>
                <span>
                  {telemetryHistory.signal === "mil_status"
                    ? "Last 50 status changes"
                    : "Last 50 readings"}
                </span>
                <h3>{telemetryHistory.label || "Telemetry history"}</h3>
                {telemetryHistory.signal === "mil_status" ? (
                  <small>
                    Derived from provider DTC count; not direct verification of the
                    dashboard lamp.
                  </small>
                ) : null}
              </div>
              <button
                type="button"
                className="fleet-maintenance-telemetry-history-close"
                onClick={() => {
                  setTelemetryHistory(null);
                  setTelemetryHistoryError("");
                }}
                aria-label="Close telemetry history"
              >
                X
              </button>
            </header>

            {telemetryHistoryLoading ? (
              <div className="fleet-maintenance-telemetry-history-state">
                Loading readings...
              </div>
            ) : telemetryHistoryError ? (
              <div className="fleet-maintenance-telemetry-history-state fleet-maintenance-telemetry-history-state--error">
                {telemetryHistoryError}
              </div>
            ) : Array.isArray(telemetryHistory.readings) &&
              telemetryHistory.readings.length ? (
              <div className="fleet-maintenance-telemetry-history-list">
                {telemetryHistory.signal === "mil_status"
                  ? telemetryHistory.readings.map((reading) => (
                      <div
                        key={`${reading.snapshotId}-${reading.recordedAt}`}
                        className="fleet-maintenance-telemetry-history-row fleet-maintenance-telemetry-history-row--diagnostic"
                      >
                        <div>
                          <strong>{formatDiagnosticReading(reading)}</strong>
                          <small>{formatDiagnosticReadingDetail(reading)}</small>
                        </div>
                        <span>
                          {formatTelemetryReadingTime(
                            getDiagnosticReadingDisplayTime(reading)
                          )}
                        </span>
                        <em>
                          {[
                            reading.source,
                            reading.snapshotId
                              ? `snapshot #${reading.snapshotId}`
                              : "",
                          ]
                            .filter(Boolean)
                            .join(" - ")}
                        </em>
                        {reading.milOn === true || Number(reading.dtcCount) > 0 ? (
                          <div className="fleet-maintenance-diagnostic-context">
                            <strong>Observed vehicle context</strong>
                            <span>
                              {formatDiagnosticIncidentContext(reading) ||
                                "No same-snapshot operating context was available"}
                            </span>
                            <small>
                              {[reading.context?.previousSnapshot?.id
                                ? `before #${reading.context.previousSnapshot.id}`
                                : "",
                              reading.context?.nextSnapshot?.id
                                ? `after #${reading.context.nextSnapshot.id}`
                                : ""]
                                .filter(Boolean)
                                .join(" / ")}
                            </small>
                          </div>
                        ) : null}
                      </div>
                    ))
                  : telemetryHistory.signal === "speed_mph"
                  ? Object.entries(
                      telemetryHistory.readings.reduce((groups, reading) => {
                        const key = formatTelemetryReadingDate(
                          reading.recordedAt || reading.capturedAt
                        );
                        groups[key] = groups[key] || [];
                        groups[key].push(reading);
                        return groups;
                      }, {})
                    ).map(([dateLabel, readings]) => (
                      <div
                        key={dateLabel}
                        className="fleet-maintenance-telemetry-history-day"
                      >
                        <h4>{dateLabel}</h4>
                        {readings.map((reading) => {
                          const captureDetail =
                            formatTelemetryCaptureDetail(reading);
                          return (
                            <div
                              key={`${reading.snapshotId}-${reading.recordedAt}`}
                              className="fleet-maintenance-telemetry-history-row"
                            >
                              <div>
                                <strong>
                                  {formatTelemetryReadingValue(
                                    reading.value,
                                    telemetryHistory.signal
                                  )}
                                </strong>
                              </div>
                              <span>
                                {formatTelemetryReadingTime(
                                  getTelemetryReadingDisplayTime(reading)
                                )}
                              </span>
                              <em>
                                {[
                                  reading.source,
                                  reading.snapshotId
                                    ? `snapshot #${reading.snapshotId}`
                                    : "",
                                  captureDetail,
                                ]
                                  .filter(Boolean)
                                  .join(" - ")}
                              </em>
                            </div>
                          );
                        })}
                      </div>
                    ))
                  : telemetryHistory.readings.map((reading) => {
                      const rawText = formatRawTelemetryReading(
                        reading,
                        telemetryHistory.signal
                      );
                      const captureDetail = formatTelemetryCaptureDetail(reading);
                      const engineOnContext = formatEngineOnContext(reading);
                      return (
                        <div
                          key={`${reading.snapshotId}-${reading.recordedAt}`}
                          className="fleet-maintenance-telemetry-history-row"
                        >
                          <div>
                            <strong>
                              {formatTelemetryReadingValue(
                                reading.value,
                                telemetryHistory.signal
                              )}
                            </strong>
                            {rawText ? <small>{rawText}</small> : null}
                            {engineOnContext ? (
                              <small>{engineOnContext}</small>
                            ) : null}
                          </div>
                          <span>
                            {formatTelemetryReadingTime(
                              getTelemetryReadingDisplayTime(reading)
                            )}
                          </span>
                          <em>
                            {[
                              reading.source,
                              reading.snapshotId
                                ? `snapshot #${reading.snapshotId}`
                                : "",
                              captureDetail,
                            ]
                              .filter(Boolean)
                              .join(" - ")}
                          </em>
                        </div>
                      );
                    })}
              </div>
            ) : (
              <div className="fleet-maintenance-telemetry-history-state">
                No readings found for this signal.
              </div>
            )}
          </section>
        </div>
      ) : null}
      {telemetrySnapshotVehicle ? (
        <TelemetrySnapshot vehicle={telemetrySnapshotVehicle}
          onClose={() => setTelemetrySnapshotVehicle(null)} />
      ) : null}
    </section>
  );
}
