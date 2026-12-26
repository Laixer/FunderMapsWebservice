import { Hono } from "hono";
import type { Context } from "hono";
import { sql } from "../db.ts";
import { sourceDocumentResource } from "../document.ts";
import { clampId, errorJson } from "../errors.ts";
import {
  classifyMissingBuildingData,
  resolveBuilding,
  resolveNeighborhood,
  type NeighborhoodResolutionFailure,
} from "../geocoder.ts";
import { recordNeighborhoodUsage } from "../neighborhood-usage.ts";
import { rateLimit } from "../rate-limit.ts";
import {
  computeOverallRisk,
  unclassifiedReliability,
  type RecoveryType,
  type Reliability,
  type Risk,
} from "../risk.ts";
import type { AppEnv } from "../index.ts";

const product = new Hono<AppEnv>();

// One 404 body per resolution-failure reason, so a consumer can pick the
// follow-up step from `code` alone (issue Laixer/FunderMaps#1002). The
// NeighborhoodResolutionFailure union is a superset of every reason the
// building endpoints can produce.
function resolutionError(
  c: Context,
  id: string,
  reason: NeighborhoodResolutionFailure,
) {
  const shownId = clampId(id);
  switch (reason) {
    case "invalid_format":
      return errorJson(
        c,
        404,
        "identifier_invalid",
        `Identifier '${shownId}' is not a recognized building, address, or neighborhood identifier format.`,
      );
    case "address_not_found":
      return errorJson(
        c,
        404,
        "address_not_found",
        `Address '${shownId}' is not a known BAG address.`,
      );
    case "not_a_building":
      return errorJson(
        c,
        404,
        "not_a_building",
        `Identifier '${shownId}' refers to a mooring or mobile-home site (ligplaats/standplaats), not a building. No foundation data exists for these objects.`,
      );
    case "building_not_found":
      return errorJson(
        c,
        404,
        "building_not_found",
        `Building '${shownId}' is not a known BAG building.`,
      );
    case "no_data_available":
      return errorJson(
        c,
        404,
        "no_data_available",
        `Building '${shownId}' is known, but no foundation data is available for it.`,
      );
    case "neighborhood_not_found":
      return errorJson(
        c,
        404,
        "neighborhood_not_found",
        `Neighborhood '${shownId}' is not a known CBS neighborhood.`,
      );
  }
}

// "restorationCostsResidence" (issue Laixer/FunderMapsStudio#31): the repair
// costs for the ONE home the request named, next to the building's
// "restorationCosts". It is the building's costs times that home's share of the
// floor area of all homes in the building (BAG gebruiksoppervlakte, whole m2),
// rounded to whole euros. The share, and the rule for when there is none, live
// in the database (data.residence_cost_share), not here:
//   - a building with one home: the share is 1;
//   - more homes: this home's area / the sum, only when every home in the
//     building has a usable area and none of them also lies in another building;
//   - otherwise no share, and the value is null.
// A request by building id names no home: null as well.
// The subquery is written out in both products that carry the field (analysis
// and risk) rather than shared as a fragment: one request stays one statement.

product.get("/analysis/:id", rateLimit("analysis3"), async (c) => {
  const id = c.req.param("id");
  const resolution = await resolveBuilding(id);
  if (!resolution.ok) return resolutionError(c, id, resolution.reason);
  const externalId = resolution.externalId;
  const addressId = resolution.addressId ?? null;

  const rows = await sql`
    SELECT
      building_id           AS "buildingId",
      neighborhood_id       AS "neighborhoodId",
      -- neighborhood_id IS the CBS buurtcode (BU + 8 digits) since the area rekey
      -- (FunderMapsWorker#158): "neighborhoodId" is the field, as "buildingId"
      -- is for the BAG id. "neighborhoodCode" carries the same code and stays
      -- for compatibility until the next API version. It still comes from
      -- geocoder.neighborhood (one primary-key lookup): make it the row's own
      -- neighborhood_id before that table's external_id is ever dropped.
      (SELECT n.external_id FROM geocoder.neighborhood n WHERE n.id = m.neighborhood_id)
                            AS "neighborhoodCode",
      construction_year     AS "constructionYear",
      construction_year_reliability AS "constructionYearReliability",
      foundation_type       AS "foundationType",
      foundation_type_reliability AS "foundationTypeReliability",
      restoration_costs     AS "restorationCosts",
      (SELECT round(m.restoration_costs * s.share)::integer
         FROM data.residence_cost_share s
        WHERE s.address_id = ${addressId}
          AND s.building_id = m.building_id
        LIMIT 1)            AS "restorationCostsResidence",
      height,
      velocity,
      ground_water_level    AS "groundWaterLevel",
      ground_level          AS "groundLevel",
      soil,
      surface_area          AS "surfaceArea",
      damage_cause          AS "damageCause",
      -- Every damage cause the model's record holds for the building, the main
      -- one first; "damageCause" stays that main one. The list is the model's
      -- own, never a join on a report's sample: the record's cause does not
      -- have to come from the report a sample belongs to, so a join would be
      -- a guess (Laixer/FunderMapsStudio#28). Today the record holds
      -- one cause, so the list holds that one. to_jsonb(m) -> 'damage_cause_list'
      -- is NULL while the record has no such column: the list is read from it
      -- from the first model version that carries it, without a change here.
      COALESCE(
        NULLIF(NULLIF(to_jsonb(m) -> 'damage_cause_list', 'null'::jsonb), '[]'::jsonb),
        CASE WHEN m.damage_cause IS NULL THEN '[]'::jsonb
             ELSE jsonb_build_array(m.damage_cause) END
      )                     AS "damageCauses",
      inquiry_type          AS "inquiryType",
      drystand,
      drystand_risk         AS "drystandRisk",
      drystand_risk_reliability AS "drystandReliability",
      bio_infection_risk    AS "bioInfectionRisk",
      bio_infection_risk_reliability AS "bioInfectionReliability",
      dewatering_depth      AS "dewateringDepth",
      dewatering_depth_risk AS "dewateringDepthRisk",
      dewatering_depth_risk_reliability AS "dewateringDepthReliability",
      unclassified_risk     AS "unclassifiedRisk",
      recovery_type         AS "recoveryType",
      -- Number of addresses (nummeraanduidingen) on this BAG pand. Consumers
      -- use it to split restoration costs per address/object within a single
      -- building (see issue #988). Precomputed in the view (== count of
      -- geocoder.address rows for this building_id).
      address_count         AS "addressCount"
    FROM data.model_risk_static m
    WHERE building_id = ${externalId}
    LIMIT 1
  `;

  if (rows.length === 0) {
    return resolutionError(
      c,
      externalId,
      await classifyMissingBuildingData(externalId),
    );
  }

  c.set("tracker", {
    tenantId: c.get("tenantId"),
    product: "analysis3",
    buildingId: externalId,
    identifier: id,
  });

  return c.json(rows[0]);
});

// /v4/product/risk — subset of `analysis` aimed at financial / valuation
// chains and dashboards (issue #985). Same data source, fewer fields.
product.get("/risk/:id", rateLimit("risk3"), async (c) => {
  const id = c.req.param("id");
  const resolution = await resolveBuilding(id);
  if (!resolution.ok) return resolutionError(c, id, resolution.reason);
  const externalId = resolution.externalId;
  const addressId = resolution.addressId ?? null;

  const rows = await sql`
    SELECT
      building_id           AS "buildingId",
      foundation_type       AS "foundationType",
      foundation_type_reliability AS "foundationTypeReliability",
      restoration_costs     AS "restorationCosts",
      (SELECT round(m.restoration_costs * s.share)::integer
         FROM data.residence_cost_share s
        WHERE s.address_id = ${addressId}
          AND s.building_id = m.building_id
        LIMIT 1)            AS "restorationCostsResidence",
      inquiry_type          AS "inquiryType",
      drystand_risk         AS "drystandRisk",
      drystand_risk_reliability AS "drystandReliability",
      bio_infection_risk    AS "bioInfectionRisk",
      bio_infection_risk_reliability AS "bioInfectionReliability",
      dewatering_depth_risk AS "dewateringDepthRisk",
      dewatering_depth_risk_reliability AS "dewateringDepthReliability",
      unclassified_risk     AS "unclassifiedRisk",
      recovery_type         AS "recoveryType"
    FROM data.model_risk_static m
    WHERE building_id = ${externalId}
    LIMIT 1
  `;

  if (rows.length === 0) {
    return resolutionError(
      c,
      externalId,
      await classifyMissingBuildingData(externalId),
    );
  }

  c.set("tracker", {
    tenantId: c.get("tenantId"),
    product: "risk3",
    buildingId: externalId,
    identifier: id,
  });

  return c.json(rows[0]);
});

// /v4/product/light — minimal output for fast chain integrations
// (issue #985). overallRisk + overallRiskReliability are derived from
// the three component risks plus the unclassified risk: the worst
// letter wins (src/risk.ts). The unclassified risk enters with the
// reliability the model gives it, else the one its source implies, both read
// from the source view beside the model view; recoveryType overrides them to
// A,established.
// The model's own reliability is a column that only models from 2027.1 on
// have, and that the source view only has once such a model was the default.
// Read by name, a view without it would fail every call; read from the row as
// JSON it is null there.
// The component risks and restoration costs are inputs only, never
// returned — the response is the single verdict (issue #1010).
product.get("/light/:id", rateLimit("light3"), async (c) => {
  const id = c.req.param("id");
  const resolution = await resolveBuilding(id);
  if (!resolution.ok) return resolutionError(c, id, resolution.reason);
  const externalId = resolution.externalId;

  const rows = await sql`
    SELECT
      m.drystand_risk         AS "drystandRisk",
      m.drystand_risk_reliability AS "drystandRiskReliability",
      m.bio_infection_risk    AS "bioInfectionRisk",
      m.bio_infection_risk_reliability AS "bioInfectionRiskReliability",
      m.dewatering_depth_risk AS "dewateringDepthRisk",
      m.dewatering_depth_risk_reliability AS "dewateringDepthRiskReliability",
      m.unclassified_risk     AS "unclassifiedRisk",
      s.unclassified_source   AS "unclassifiedSource",
      to_jsonb(s) ->> 'unclassified_risk_reliability' AS "unclassifiedRiskReliability",
      m.recovery_type         AS "recoveryType"
    FROM data.model_risk_static m
    LEFT JOIN data.model_risk_static_source s ON s.building_id = m.building_id
    WHERE m.building_id = ${externalId}
    LIMIT 1
  `;

  if (rows.length === 0) {
    return resolutionError(
      c,
      externalId,
      await classifyMissingBuildingData(externalId),
    );
  }

  const row = rows[0] as {
    drystandRisk: Risk | null;
    drystandRiskReliability: Reliability | null;
    bioInfectionRisk: Risk | null;
    bioInfectionRiskReliability: Reliability | null;
    dewateringDepthRisk: Risk | null;
    dewateringDepthRiskReliability: Reliability | null;
    unclassifiedRisk: Risk | null;
    unclassifiedSource: string | null;
    unclassifiedRiskReliability: Reliability | null;
    recoveryType: RecoveryType | null;
  };

  // unclassified_risk is a class from research, a QuickScan, a recovery or the
  // block. Models from 2027.1 on say themselves how reliable it is; without
  // that, its source decides.
  const overall = computeOverallRisk(
    [
      { risk: row.drystandRisk, reliability: row.drystandRiskReliability },
      { risk: row.bioInfectionRisk, reliability: row.bioInfectionRiskReliability },
      { risk: row.dewateringDepthRisk, reliability: row.dewateringDepthRiskReliability },
      {
        risk: row.unclassifiedRisk,
        reliability: row.unclassifiedRiskReliability ?? unclassifiedReliability(row.unclassifiedSource),
      },
    ],
    row.recoveryType,
  );

  c.set("tracker", {
    tenantId: c.get("tenantId"),
    product: "light3",
    buildingId: externalId,
    identifier: id,
  });

  return c.json({
    overallRisk: overall.risk,
    overallRiskReliability: overall.reliability,
  });
});

// /v4/product/facade_scan and /v4/product/foundation-research — summarized
// outcomes of *actually performed* research (issue Laixer/FunderMaps#1003),
// complementing the model-based `analysis` for the NWWI valuation chain.
// Building-level: the latest inquiry of the given type (by document_date)
// whose report is still fresh — facade scan (QuickScan) 3 years,
// foundation research 5 years. `validUntil` = document_date + that window.
//
// The facade classifications reuse the exact derivation behind the public
// maplayer.facade_scan map layer: a stored classification enum wins,
// otherwise the raw measurement is classified (skewed_* in mm,
// settlement_speed in mm/year); facadeCrack is the worst of the four
// facade-crack observations.
//
// settlement_speed is entered NEGATIVE (zakking = -mm/yr; the table has
// CHECK (settlement_speed <= 0) since 2026-08-22). Classify on abs() so the
// sign can never bucket a sinking house as 'nil' — before this, 1,096 of
// 1,277 facade-scan settlements were served as 'nil' because the entry
// conventions were split between authors.
//
// Deliberately NOT filtered on audit_status: the facade-scan intake is
// bulk-imported and sits at pending_review (6.1k of 6.1k) — the public
// facade_scan map layer serves the same rows without an audit filter, so
// filtering here would empty the product.
//
// The upper document_date bound guards against future-dated data-entry
// errors (real examples in prod: 2062, even year 19229) winning "latest"
// and producing absurd validUntil values.
//
// `resource` (issue Laixer/FunderMapsApi#140): a signed link to the source
// document of the served record. Freshness follows the data window above —
// no separate document-age rule — and the key is OMITTED (not null) when
// the dossier has no document on file. See src/document.ts.
//
// A PRIVATE rapportage (access_policy, Studio #27) is only ever served to a key of the organisation that owns its data
// (data_owner_organization_id = the key's tenant); every other key gets the newest SHARED one, as if the private one
// were not there. Stricter than the platform API, which also lets FunderMaps' own people read it: this is the paid
// product for outside callers, and no FunderMaps app reads it. A request without a tenant gets shared rows only.
async function latestResearchOutcome(
  externalId: string,
  type: "facade_scan" | "foundation_research",
  freshnessYears: number,
  tenantId: string | undefined,
) {
  const rows = await sql`
    SELECT
      s.building_id AS "buildingId",
      i.id          AS "inquiryId",
      i.type::text  AS "inquiryType",
      to_char(i.document_date, 'YYYY-MM-DD') AS "documentDate",
      to_char(i.document_date + make_interval(years => ${freshnessYears}), 'YYYY-MM-DD') AS "validUntil",
      i.document_file AS "documentFile",
      s.facade_scan_risk::text AS "facadeScanRisk",
      CASE
        WHEN abs(s.settlement_speed) < 0.5 THEN 'nil'
        WHEN abs(s.settlement_speed) < 2   THEN 'small'
        WHEN abs(s.settlement_speed) < 3   THEN 'mediocre'
        WHEN abs(s.settlement_speed) < 4   THEN 'big'
        WHEN abs(s.settlement_speed) >= 4  THEN 'very_big'
      END AS "settlementSpeed",
      COALESCE(s.skewed_parallel_facade, CASE
        WHEN s.skewed_parallel < 75   THEN 'very_big'::report.rotation_type
        WHEN s.skewed_parallel < 100  THEN 'big'
        WHEN s.skewed_parallel < 200  THEN 'mediocre'
        WHEN s.skewed_parallel < 300  THEN 'small'
        WHEN s.skewed_parallel >= 300 THEN 'nil'
      END)::text AS "skewedParallelFacade",
      COALESCE(s.skewed_perpendicular_facade, CASE
        WHEN s.skewed_perpendicular < 75   THEN 'very_big'::report.rotation_type
        WHEN s.skewed_perpendicular < 100  THEN 'big'
        WHEN s.skewed_perpendicular < 200  THEN 'mediocre'
        WHEN s.skewed_perpendicular < 300  THEN 'small'
        WHEN s.skewed_perpendicular >= 300 THEN 'nil'
      END)::text AS "skewedPerpendicularFacade",
      GREATEST(
        COALESCE(s.crack_facade_front_type, CASE
          WHEN s.crack_facade_front_size::integer = 0 THEN 'nil'::report.crack_type
          WHEN s.crack_facade_front_size::integer = 1 THEN 'small'
          WHEN s.crack_facade_front_size::integer < 3 THEN 'mediocre'
          WHEN s.crack_facade_front_size::integer >= 3 THEN 'big'
        END),
        COALESCE(s.crack_facade_back_type, CASE
          WHEN s.crack_facade_back_size::integer = 0 THEN 'nil'::report.crack_type
          WHEN s.crack_facade_back_size::integer = 1 THEN 'small'
          WHEN s.crack_facade_back_size::integer < 3 THEN 'mediocre'
          WHEN s.crack_facade_back_size::integer >= 3 THEN 'big'
        END),
        COALESCE(s.crack_facade_left_type, CASE
          WHEN s.crack_facade_left_size::integer = 0 THEN 'nil'::report.crack_type
          WHEN s.crack_facade_left_size::integer = 1 THEN 'small'
          WHEN s.crack_facade_left_size::integer < 3 THEN 'mediocre'
          WHEN s.crack_facade_left_size::integer >= 3 THEN 'big'
        END),
        COALESCE(s.crack_facade_right_type, CASE
          WHEN s.crack_facade_right_size::integer = 0 THEN 'nil'::report.crack_type
          WHEN s.crack_facade_right_size::integer = 1 THEN 'small'
          WHEN s.crack_facade_right_size::integer < 3 THEN 'mediocre'
          WHEN s.crack_facade_right_size::integer >= 3 THEN 'big'
        END)
      )::text AS "facadeCrack",
      s.overall_quality::text  AS "overallQuality",
      s.recovery_advised       AS "recoveryAdvised",
      s.enforcement_term::text AS "enforcementTerm",
      con.name                 AS "contractor"
    FROM report.inquiry i
    JOIN report.inquiry_sample s ON s.inquiry_id = i.id
    LEFT JOIN application.attribution a ON a.id = i.attribution_id
    LEFT JOIN application.contractor con ON con.id = a.contractor_id
    WHERE s.building_id = ${externalId}
      AND i.type = ${type}::report.inquiry_type
      AND i.document_date > CURRENT_DATE - make_interval(years => ${freshnessYears})
      AND i.document_date <= CURRENT_DATE + interval '3 months'
      AND (i.access_policy IS DISTINCT FROM 'private' OR i.data_owner_organization_id = ${tenantId ?? null}::uuid)
    ORDER BY i.document_date DESC, s.create_date DESC
    LIMIT 1
  `;
  return rows[0];
}

// Shared 404 tail for the research endpoints: building-shaped failures keep
// the standard reasons; a known building without (fresh) research gets a
// product-specific no_data_available message.
async function researchNotFound(
  c: Context,
  id: string,
  externalId: string,
  productLabel: string,
  freshnessYears: number,
) {
  const reason = await classifyMissingBuildingData(externalId);
  if (reason !== "no_data_available") {
    return resolutionError(c, externalId, reason);
  }
  return errorJson(
    c,
    404,
    "no_data_available",
    `Building '${clampId(id)}' is known, but no ${productLabel} result from the last ${freshnessYears} years is available for it.`,
  );
}

// Spread into the response: `{ resource }` when the record has a source
// document, `{}` otherwise — so the key is absent rather than null.
function withResource(documentFile: string | null) {
  const resource = sourceDocumentResource(documentFile);
  return resource ? { resource } : {};
}

product.get("/facade_scan/:id", rateLimit("facade_scan4"), async (c) => {
  const id = c.req.param("id");
  const resolution = await resolveBuilding(id);
  if (!resolution.ok) return resolutionError(c, id, resolution.reason);
  const externalId = resolution.externalId;

  const row = await latestResearchOutcome(externalId, "facade_scan", 3, c.get("tenantId"));
  if (!row) {
    return researchNotFound(c, id, externalId, "facade scan (QuickScan)", 3);
  }

  c.set("tracker", {
    tenantId: c.get("tenantId"),
    product: "facade_scan4",
    buildingId: externalId,
    identifier: id,
  });

  return c.json({
    buildingId: row.buildingId,
    inquiryId: row.inquiryId,
    inquiryType: row.inquiryType,
    documentDate: row.documentDate,
    validUntil: row.validUntil,
    facadeScanRisk: row.facadeScanRisk,
    settlementSpeed: row.settlementSpeed,
    skewedParallelFacade: row.skewedParallelFacade,
    skewedPerpendicularFacade: row.skewedPerpendicularFacade,
    facadeCrack: row.facadeCrack,
    contractor: row.contractor,
    ...withResource(row.documentFile),
  });
});

product.get(
  "/foundation-research/:id",
  rateLimit("foundation_research4"),
  async (c) => {
    const id = c.req.param("id");
    const resolution = await resolveBuilding(id);
    if (!resolution.ok) return resolutionError(c, id, resolution.reason);
    const externalId = resolution.externalId;

    const row = await latestResearchOutcome(
      externalId,
      "foundation_research",
      5,
      c.get("tenantId"),
    );
    if (!row) {
      return researchNotFound(c, id, externalId, "foundation research", 5);
    }

    c.set("tracker", {
      tenantId: c.get("tenantId"),
      product: "foundation_research4",
      buildingId: externalId,
      identifier: id,
    });

    return c.json({
      buildingId: row.buildingId,
      inquiryId: row.inquiryId,
      inquiryType: row.inquiryType,
      documentDate: row.documentDate,
      validUntil: row.validUntil,
      settlementSpeed: row.settlementSpeed,
      skewedParallelFacade: row.skewedParallelFacade,
      skewedPerpendicularFacade: row.skewedPerpendicularFacade,
      facadeCrack: row.facadeCrack,
      overallQuality: row.overallQuality,
      recoveryAdvised: row.recoveryAdvised,
      enforcementTerm: row.enforcementTerm,
      contractor: row.contractor,
      ...withResource(row.documentFile),
    });
  },
);

product.get("/statistics/:id", rateLimit("statistics3"), async (c) => {
  const id = c.req.param("id");
  const resolution = await resolveNeighborhood(id);
  if (!resolution.ok) return resolutionError(c, id, resolution.reason);
  const neighborhoodId = resolution.neighborhoodId;

  // Resolve municipality via neighborhood → district → municipality
  const muniRows = await sql`
    SELECT d.municipality_id
    FROM geocoder.neighborhood n
    JOIN geocoder.district d ON d.id = n.district_id
    WHERE n.id = ${neighborhoodId}
    LIMIT 1
  `;
  const municipalityId = muniRows[0]?.municipality_id ?? null;

  const [
    foundationTypes,
    constructionYears,
    dataCollected,
    foundationRisk,
    buildingsRestored,
    incidentCounts,
    municipalityIncidents,
    reportCounts,
    municipalityReports,
  ] = await Promise.all([
    sql`
      SELECT foundation_type AS "foundationType", round(percentage::numeric, 2) AS percentage
      FROM data.statistics_product_foundation_type
      WHERE neighborhood_id = ${neighborhoodId}
    `,
    sql`
      SELECT year_from AS "yearFrom", count
      FROM data.statistics_product_construction_years
      WHERE neighborhood_id = ${neighborhoodId}
    `,
    sql`
      SELECT round(percentage::numeric, 2) AS percentage
      FROM data.statistics_product_data_collected
      WHERE neighborhood_id = ${neighborhoodId}
      LIMIT 1
    `,
    sql`
      SELECT foundation_risk AS "foundationRisk", round(percentage::numeric, 2) AS percentage
      FROM data.statistics_product_foundation_risk
      WHERE neighborhood_id = ${neighborhoodId}
    `,
    sql`
      SELECT count
      FROM data.statistics_product_buildings_restored
      WHERE neighborhood_id = ${neighborhoodId}
      LIMIT 1
    `,
    sql`
      SELECT year, count
      FROM data.statistics_product_incidents
      WHERE neighborhood_id = ${neighborhoodId}
    `,
    municipalityId
      ? sql`
          SELECT year, count
          FROM data.statistics_product_incident_municipality
          WHERE municipality_id = ${municipalityId}
        `
      : Promise.resolve([]),
    sql`
      SELECT year, count
      FROM data.statistics_product_inquiries
      WHERE neighborhood_id = ${neighborhoodId}
    `,
    municipalityId
      ? sql`
          SELECT year, count
          FROM data.statistics_product_inquiry_municipality
          WHERE municipality_id = ${municipalityId}
        `
      : Promise.resolve([]),
  ]);

  // Track usage
  const building = await resolveBuilding(id);
  if (building.ok) {
    c.set("tracker", {
      tenantId: c.get("tenantId"),
      product: "statistics3",
      buildingId: building.externalId,
      identifier: id,
    });
  } else {
    // A neighbourhood id has no building to be recorded under: it goes in the
    // usage record for neighbourhoods (src/neighborhood-usage.ts). Not awaited.
    recordNeighborhoodUsage({
      tenantId: c.get("tenantId"),
      product: "statistics3",
      identifier: id,
    });
  }

  return c.json({
    foundationTypeDistribution: foundationTypes,
    constructionYearDistribution: constructionYears,
    dataCollectedPercentage: dataCollected[0]?.percentage ?? 0,
    foundationRiskDistribution: foundationRisk,
    totalBuildingRestoredCount: buildingsRestored[0]?.count ?? 0,
    totalIncidentCount: incidentCounts,
    municipalityIncidentCount: municipalityIncidents,
    totalReportCount: reportCounts,
    municipalityReportCount: municipalityReports,
  });
});

export default product;
