// ------------------------------------------------------------
// /server/routes/metrics.js
// Fleet metrics endpoints for dashboard summary, vehicle cards,
// and trend charts.
// ------------------------------------------------------------

const express = require("express");
const pool = require("../db");
const { refreshTripTollCaches } = require("../services/tolls/syncTolls");
const { ensureTollReconciliationSchema, withTripTollInvoiceTotal } = require("../services/tollInvoiceTotals");
const { ensureTollAuditSchema } = require("../services/tolls/tollAuditService");
const {
  getExpenseBreakdown,
  getTollMetricsDetail,
} = require("../services/metrics/summaryService");
const {
  getTollAccountBalance,
  reconcileTollAccountBalance,
} = require("../services/metrics/tollAccountBalanceService");


const router = express.Router();
const { requirePermission } = require('../auth/middleware');
const { getOffTripActivity } = require('../services/metrics/offTripActivityService');

router.get('/off-trip-audit/activity', requirePermission('telemetry.read'), async (req, res) => {
  try {
    res.json(await getOffTripActivity(req.query));
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status === 400 ? error.message : 'Failed to load off-trip GPS activity' });
  }
});
const { limitMetricRead } = require("../services/metrics/metricReadLimiter");
const { savedMetricReport } = require("../services/metrics/metricReportCache");
const { saveAdminActivity } = require("../services/metrics/adminActivityService");
const operationsForecast = require("../services/metrics/operationsForecastService");

function operationsEndpoint(action) {
  return async (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(await action(req));
    } catch (error) {
      if (!error.statusCode) console.error("[operations forecast]", error);
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Operations Forecast could not complete the request." });
    }
  };
}

router.get("/operations-forecast", operationsEndpoint(req => operationsForecast.getForecast(pool, req.query)));
router.post("/operations-forecast/refresh", operationsEndpoint(req => operationsForecast.getForecast(pool, req.body, { refresh: true })));
router.get("/operations-forecast/settings", operationsEndpoint(() => operationsForecast.getMetadata(pool)));
router.put("/operations-forecast/settings", operationsEndpoint(req => operationsForecast.saveSettings(pool, req.body)));
router.post("/operations-forecast/scenario", operationsEndpoint(req => operationsForecast.compareScenario(pool, req.body)));
router.post("/operations-forecast/labor", operationsEndpoint(req => operationsForecast.recordLabor(pool, req.body)));
router.post("/operations-forecast/briefing/:id", operationsEndpoint(req => operationsForecast.briefing(pool, req.params.id, { refresh: req.body?.refresh === true })));
router.get("/operations-forecast/accuracy", operationsEndpoint(() => operationsForecast.accuracy(pool)));

router.post('/admin-activity', async (req, res) => {
  try {
    await saveAdminActivity(req.body);
    return res.sendStatus(204);
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.status === 400 ? error.message : 'Failed to save admin activity' });
  }
});

router.get("/", savedMetricReport('summary'));

router.get("/summary", savedMetricReport('summary'));

router.get("/vehicles", savedMetricReport('vehicles'));

router.get("/off-trip-audit", savedMetricReport('offTripAudit'));

router.get("/expenses/detail", limitMetricRead(async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    return res.json(await getExpenseBreakdown(req.query.range || "30d"));
  } catch (err) {
    console.error("GET /api/metrics/expenses/detail failed:", err);
    return res.status(500).json({ error: "Failed to load expense breakdown" });
  }
}));

router.get("/tolls/detail", limitMetricRead(async (req, res) => {
  try {
    const data = await getTollMetricsDetail(req.query.range || "30d");
    return res.json(data);
  } catch (err) {
    console.error("GET /api/metrics/tolls/detail failed:", err);
    return res.status(500).json({ error: "Failed to load toll detail" });
  }
}));

router.get("/tolls/account-balance", async (_req, res) => {
  try {
    return res.json(await getTollAccountBalance());
  } catch (err) {
    console.error("GET /api/metrics/tolls/account-balance failed:", err);
    return res.status(500).json({ error: "Failed to load toll account balance" });
  }
});

router.put("/tolls/account-balance", async (req, res) => {
  try {
    return res.json(await reconcileTollAccountBalance(req.body?.amount));
  } catch (err) {
    console.error("PUT /api/metrics/tolls/account-balance failed:", err);
    return res.status(err.status || 500).json({ error: err.message || "Failed to reconcile toll account balance" });
  }
});

router.get("/parking", savedMetricReport('parking'));

router.get("/parking/home-transfers", savedMetricReport('homeTransfers'));

// Retired: never generate AI briefings, including from stale clients.
router.all(['/daily-brief', '/daily-brief/context', '/daily-brief/latest'], (req, res) => {
  res.status(410).json({ error: 'Daily business briefings have been retired.' });
});

router.put("/tolls/trips/:tripId/reconcile-invoices", async (req, res) => {
  const tripId = Number(req.params.tripId);
  const amount = req.body?.amount;
  if (!Number.isSafeInteger(tripId) || tripId <= 0 || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "A valid trip and invoice total are required" });
  }
  try {
    await ensureTollReconciliationSchema(pool);
    const updated = await withTripTollInvoiceTotal(pool, tripId, async (client, invoiceTotal) => {
      if (invoiceTotal !== amount) return false;
      const result = await client.query(
        `UPDATE trips
         SET toll_charged_total = $2, toll_total = $2, toll_charged_manually = false, updated_at = NOW()
         WHERE id = $1 AND deleted_at IS NULL AND toll_review_status = 'billed'
           AND toll_charged_total < $2::numeric`,
        [tripId, invoiceTotal]
      );
      return result.rowCount > 0;
    });
    if (!updated) return res.status(409).json({ error: "The invoice or billed total changed. Review the refreshed audit." });
    return res.json({ ok: true });
  } catch (err) {
    console.error("Could not reconcile billed toll invoices:", err);
    return res.status(500).json({ error: "Could not reconcile billed toll invoices" });
  }
});

router.put("/tolls/post-billing/:tripId/covered", async (req, res) => {
  const tripId = Number(req.params.tripId);
  const rawIds = req.body?.charge_ids;
  const chargeIds = Array.isArray(rawIds) ? [...new Set(rawIds.map(Number))] : [];
  if (!Number.isSafeInteger(tripId) || tripId <= 0 || !chargeIds.length ||
    chargeIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    return res.status(400).json({ error: "A trip and valid toll charge IDs are required" });
  }

  try {
    await ensureTollAuditSchema();
    const result = await pool.query(
      `WITH current_charges AS (
        SELECT id FROM toll_charges
        WHERE matched_trip_id = $1 AND id = ANY($2::bigint[])
        ORDER BY id FOR UPDATE
      )
      UPDATE toll_charges tc
      SET post_billing_covered_at = COALESCE(tc.post_billing_covered_at, NOW())
      FROM current_charges
      WHERE tc.id = current_charges.id
        AND (SELECT COUNT(*) FROM current_charges) = cardinality($2::bigint[])`,
      [tripId, chargeIds]
    );
    if (result.rowCount !== chargeIds.length) {
      return res.status(409).json({ error: "A toll assignment changed. Review the updated charges before ignoring them." });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("Could not mark post-billing tolls covered:", err);
    return res.status(500).json({ error: "Could not mark post-billing tolls covered" });
  }
});

router.put("/tolls/charges/:tollChargeId/assign-trip", async (req, res) => {
  const tollChargeId = Number(req.params.tollChargeId);
  const rawTripId = req.body?.trip_id;
  const expectedTripId = req.body?.expected_trip_id;
  const disposition =
    typeof req.body?.disposition === "string"
      ? req.body.disposition.trim().toLowerCase()
      : "";
  const isOffTrip = disposition === "off_trip" || rawTripId === "__off_trip__";
  const tripId = isOffTrip ? null : Number(rawTripId);

  if (!Number.isInteger(tollChargeId) || tollChargeId <= 0) {
    return res.status(400).json({ error: "Invalid toll charge id" });
  }

  if (!isOffTrip && (!Number.isInteger(tripId) || tripId <= 0)) {
    return res.status(400).json({ error: "trip_id is required" });
  }
  if (expectedTripId != null && (!Number.isInteger(expectedTripId) || expectedTripId <= 0)) {
    return res.status(400).json({ error: "Invalid current trip id" });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const tollResult = await client.query(
      `
        SELECT
          tc.id,
          tc.trxn_at,
          tc.matched_vehicle_id,
          tc.matched_trip_id,
          COALESCE(v.turo_vehicle_id, current_trip.turo_vehicle_id) AS matched_vehicle_turo_id
        FROM toll_charges tc
        LEFT JOIN vehicles v
          ON v.id = tc.matched_vehicle_id
        LEFT JOIN trips current_trip ON current_trip.id = tc.matched_trip_id
        WHERE tc.id = $1
        FOR UPDATE OF tc
      `,
      [tollChargeId]
    );

    const tollCharge = tollResult.rows[0];
    let trip = null;

    if (!isOffTrip) {
      const tripResult = await client.query(
        `
          SELECT
            t.id,
            t.turo_vehicle_id
          FROM trips t
          WHERE t.id = $1
            AND t.deleted_at IS NULL
            AND COALESCE(lower(t.workflow_stage), '') <> 'canceled'
            AND COALESCE(lower(t.status), '') NOT IN ('canceled', 'cancelled')
          LIMIT 1
        `,
        [tripId]
      );
      trip = tripResult.rows[0];
    }

    if (!tollCharge) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Toll charge not found" });
    }
    if (expectedTripId !== undefined &&
      (tollCharge.matched_trip_id == null ? null : Number(tollCharge.matched_trip_id)) !== expectedTripId) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This toll's assignment changed. The audit has been refreshed." });
    }

    if (!isOffTrip && !trip) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Trip not found" });
    }

    if (
      !isOffTrip &&
      tollCharge.matched_vehicle_turo_id &&
      trip.turo_vehicle_id &&
      String(tollCharge.matched_vehicle_turo_id) !== String(trip.turo_vehicle_id)
    ) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Selected trip does not match the toll charge vehicle",
      });
    }

    if (isOffTrip) {
      await client.query("SELECT set_config('denmark.toll_assignment_actor', 'manual_metrics', true)");
      await client.query(
        `
          UPDATE toll_charges
          SET
            matched_trip_id = NULL,
            match_status = CASE
              WHEN matched_vehicle_id IS NOT NULL THEN 'vehicle_matched'
              ELSE 'unmatched'
            END,
            review_status = 'dismissed',
            updated_at = NOW()
          WHERE id = $1
        `,
        [tollChargeId]
      );
    } else {
      await client.query("SELECT set_config('denmark.toll_assignment_actor', 'manual_metrics', true)");
      await client.query(
        `
          UPDATE toll_charges
          SET
            matched_trip_id = $2,
            match_status = 'trip_matched',
            review_status = CASE
              WHEN review_status IN ('pending', 'matched') THEN 'matched'
              ELSE review_status
            END,
            updated_at = NOW()
          WHERE id = $1
        `,
        [tollChargeId, tripId]
      );
    }

    await refreshTripTollCaches(client);
    await client.query("COMMIT");

    return res.json({
      ok: true,
      toll_charge_id: tollChargeId,
      trip_id: tripId,
      disposition: isOffTrip ? "off_trip" : "trip_matched",
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("PUT /api/metrics/tolls/charges/:tollChargeId/assign-trip failed:", err);
    return res.status(500).json({ error: "Failed to assign toll charge to trip" });
  } finally {
    client.release();
  }
});

router.get("/vehicles/:vehicleId/financial-detail", savedMetricReport('vehicleFinancial', req => ({ ...req.query, vehicleId: req.params.vehicleId })));

router.put("/off-trip-audit/review", async (req, res) => {
  try {
    const auditKey =
      typeof req.body?.audit_key === "string" ? req.body.audit_key.trim() : "";
    const reviewStatus =
      typeof req.body?.review_status === "string"
        ? req.body.review_status.trim().toLowerCase()
        : "";
    const reviewReason =
      typeof req.body?.review_reason === "string"
        ? req.body.review_reason.trim()
        : "";
    const reconciledOffTripMiles =
      req.body?.reconciled_off_trip_miles === "" ||
      req.body?.reconciled_off_trip_miles == null
        ? null
        : Number(req.body.reconciled_off_trip_miles);

    if (!auditKey) {
      return res.status(400).json({ error: "audit_key is required" });
    }

    const allowedStatuses = new Set(["", "validated", "reconciled", "ignored"]);
    if (!allowedStatuses.has(reviewStatus)) {
      return res.status(400).json({ error: "Invalid review_status" });
    }

    if (
      reconciledOffTripMiles != null &&
      (!Number.isFinite(reconciledOffTripMiles) || reconciledOffTripMiles < 0)
    ) {
      return res.status(400).json({ error: "Invalid reconciled_off_trip_miles" });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const { rows } = await client.query(
        `
          SELECT value
          FROM app_settings
          WHERE key = 'metrics.off_trip_audit_reviews'
          FOR UPDATE
        `
      );

      const currentValue =
        rows[0]?.value && typeof rows[0].value === "object" && !Array.isArray(rows[0].value)
          ? { ...rows[0].value }
          : {};

      if (!reviewStatus && !reviewReason && reconciledOffTripMiles == null) {
        delete currentValue[auditKey];
      } else {
        currentValue[auditKey] = {
          review_status: reviewStatus || null,
          review_reason: reviewReason || null,
          reconciled_off_trip_miles: reconciledOffTripMiles,
          reviewed_at: new Date().toISOString(),
        };
      }

      const upsertResult = await client.query(
        `
          INSERT INTO app_settings (key, value, updated_at)
          VALUES ('metrics.off_trip_audit_reviews', $1::jsonb, NOW())
          ON CONFLICT (key)
          DO UPDATE SET
            value = EXCLUDED.value,
            updated_at = NOW()
          RETURNING value, updated_at
        `,
        [JSON.stringify(currentValue)]
      );

      await client.query("COMMIT");

      return res.json({
        ok: true,
        audit_key: auditKey,
        review: currentValue[auditKey] || null,
        updated_at: upsertResult.rows[0]?.updated_at || null,
      });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("PUT /api/metrics/off-trip-audit/review failed:", err);
    return res.status(500).json({ error: "Failed to save off-trip audit review" });
  }
});

router.get("/trends", savedMetricReport('trends'));

module.exports = router;
