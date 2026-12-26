import { describe, test, expect, mock, beforeEach } from "bun:test";

// The /v4/product/risk handler has no pure logic to test in isolation — it
// resolves an id, runs one SQL projection, and returns the row. The parts
// worth pinning are its control flow (the two 404 branches, the risk3
// tracker tag) and the *field contract*: risk is a strict subset of
// analysis (issue #985), and a typo'd or dropped alias is a silent,
// consumer-visible regression on a billable surface.
//
// We can't hit the real (billable) DB here, and postgres.js does the
// column→key aliasing server-side, so we mock db.sql — capturing the query
// text so we can assert the selected aliases. Geocoder resolution runs for
// real: a BAG pand id (NL.IMBAG.PAND.*) resolves to itself with no DB call,
// so it needs no stubbing. rateLimit() is a no-op without auth context (it
// short-circuits to next() when apiKeyId/tenantId are unset).

let capturedQuery = "";
// The values the last sql call was given, in order (its bind parameters).
let capturedValues: unknown[] = [];
let queryRows: unknown[] = [];
// When set, each sql call consumes the next entry instead of queryRows —
// needed for flows that issue multiple, differently-shaped queries
// (address resolution → product query → miss classification).
let queryQueue: unknown[][] = [];

mock.module("../db.ts", () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    capturedQuery = strings.join("");
    capturedValues = values;
    return Promise.resolve(queryQueue.length > 0 ? queryQueue.shift() : queryRows);
  },
}));

// The research endpoints sign a link to the source document (issue
// Laixer/FunderMapsApi#140). The process-wide linker reads S3_* from the
// environment, which CI does not set — so swap in one built from dummy
// credentials. Presigning is local (no network), so the real signing code
// runs; the omit-vs-present decision is what these tests pin.
const { createDocumentLinker } = await import("../document.ts");
mock.module("../document.ts", () => ({
  sourceDocumentResource: createDocumentLinker({
    endpoint: "https://s3.example.com",
    region: "us-east-1",
    bucket: "fundermaps",
    accessKeyId: "AKIATEST",
    secretAccessKey: "secret",
  }),
}));

const product = (await import("./product.ts")).default;

const BAG = "NL.IMBAG.PAND.0599100000654061";

// A representative model_risk_static row as the handler's SQL aliases it.
const RISK_ROW = {
  buildingId: BAG,
  foundationType: "wood",
  foundationTypeReliability: "established",
  restorationCosts: 95000,
  inquiryType: "monitoring",
  drystandRisk: "c",
  drystandReliability: "established",
  bioInfectionRisk: "b",
  bioInfectionReliability: "established",
  dewateringDepthRisk: "a",
  dewateringDepthReliability: "indicative",
  unclassifiedRisk: "d",
  recoveryType: "table",
};

beforeEach(() => {
  capturedQuery = "";
  capturedValues = [];
  queryRows = [];
  queryQueue = [];
});

describe("GET /risk/:id", () => {
  test("unrecognized id format → 404 identifier_invalid (never touches the product query)", async () => {
    const res = await product.request(`/risk/not-a-bag-id`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("identifier_invalid");
    expect(body.message).toContain("not-a-bag-id");
    expect(capturedQuery).toBe(""); // bailed before the SQL ran
  });

  test("resolved id with a row → 200 and the row is returned verbatim", async () => {
    queryRows = [RISK_ROW];
    const res = await product.request(`/risk/${BAG}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(RISK_ROW);
  });

  test("query targets the model_risk_static view by building_id", async () => {
    queryRows = [RISK_ROW];
    await product.request(`/risk/${BAG}`);
    expect(capturedQuery).toContain("FROM data.model_risk_static");
    expect(capturedQuery).toContain("WHERE building_id =");
  });

  // The fields added/aligned in this change (issue #985): risk must mirror
  // analysis. Pin the exact output keys so an alias typo or drift fails here.
  test("selects inquiryType and unclassifiedRisk (added to mirror analysis)", async () => {
    queryRows = [RISK_ROW];
    await product.request(`/risk/${BAG}`);
    expect(capturedQuery).toContain('AS "inquiryType"');
    expect(capturedQuery).toContain('AS "unclassifiedRisk"');
  });

  test("reliability keys are aligned to the analysis names (no *RiskReliability)", async () => {
    queryRows = [RISK_ROW];
    await product.request(`/risk/${BAG}`);
    expect(capturedQuery).toContain('AS "drystandReliability"');
    expect(capturedQuery).toContain('AS "bioInfectionReliability"');
    expect(capturedQuery).toContain('AS "dewateringDepthReliability"');
    // The pre-alignment aliases must not linger anywhere in the projection.
    expect(capturedQuery).not.toContain('RiskReliability"');
  });
});

// The 404 reason split for issue Laixer/FunderMaps#1002: consumers must be
// able to pick the follow-up step (resubmit corrected address / request a
// QuickScan / do nothing) from `code` alone. Exercised through the /risk
// handler with the real geocoder against the mocked db; the same
// resolutionError path serves analysis and light.
describe("GET /risk/:id — 404 reason codes (issue #1002)", () => {
  const ADDRESS = "NL.IMBAG.NUMMERAANDUIDING.0599200000654061";

  test("pand id unknown in BAG → building_not_found", async () => {
    // product query misses, then geocoder.building lookup misses too
    queryQueue = [[], []];
    const res = await product.request(`/risk/${BAG}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("building_not_found");
    expect(body.message).toContain(BAG);
    // The classification query ran against geocoder.building.
    expect(capturedQuery).toContain("FROM geocoder.building");
  });

  test("pand known but no data row → no_data_available (the QuickScan case)", async () => {
    queryQueue = [[], [{ building_type: "house" }]];
    const res = await product.request(`/risk/${BAG}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("no_data_available");
    expect(body.message).toContain(BAG);
  });

  test("address resolving to a ligplaats → not_a_building (no classification query needed)", async () => {
    queryQueue = [[{ building_id: "NL.IMBAG.LIGPLAATS.0599020000123456" }]];
    const res = await product.request(`/risk/${ADDRESS}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("not_a_building");
    // Bailed at resolution: the last query was the address lookup, not
    // the product query or geocoder.building.
    expect(capturedQuery).toContain("FROM geocoder.address");
  });

  test("address resolving to a standplaats → not_a_building", async () => {
    queryQueue = [[{ building_id: "NL.IMBAG.STANDPLAATS.0599030000123456" }]];
    const res = await product.request(`/risk/${ADDRESS}`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_a_building");
  });

  test("unknown address → address_not_found", async () => {
    queryQueue = [[]];
    const res = await product.request(`/risk/${ADDRESS}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("address_not_found");
    expect(body.message).toContain(ADDRESS);
  });

  test("address resolving to a pand with a data row → 200", async () => {
    queryQueue = [[{ building_id: BAG }], [RISK_ROW]];
    const res = await product.request(`/risk/${ADDRESS}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(RISK_ROW);
  });
});

// Issue Laixer/FunderMapsStudio#31: next to the building's restorationCosts,
// the costs for the ONE home the request named. The share and its rule live in
// the database view data.residence_cost_share; what this service owns, and
// what is pinned here, is (1) that both products that carry restorationCosts
// read the view for the row's own building, (2) that the home is the address
// the request named and nothing else, so a request by pand id asks for no
// home, and (3) that the value is passed on as the database gave it.
describe("restorationCostsResidence: the repair costs for the one home asked for", () => {
  const ADDRESS = "NL.IMBAG.NUMMERAANDUIDING.0599200000654061";

  for (const route of ["analysis", "risk"] as const) {
    test(`${route} selects the field from the share view, for the row's own building`, async () => {
      queryRows = [RISK_ROW];
      await product.request(`/${route}/${BAG}`);
      expect(capturedQuery).toContain('AS "restorationCostsResidence"');
      expect(capturedQuery).toContain("round(m.restoration_costs * s.share)::integer");
      expect(capturedQuery).toContain("FROM data.residence_cost_share s");
      expect(capturedQuery).toContain("s.building_id = m.building_id");
      expect(capturedQuery).toContain("FROM data.model_risk_static m");
      // the building's own figure is still there, untouched
      expect(capturedQuery).toContain('restoration_costs     AS "restorationCosts"');
    });

    test(`${route} asked with an address: that address is the home`, async () => {
      queryQueue = [[{ building_id: BAG }], [RISK_ROW]];
      await product.request(`/${route}/${ADDRESS}`);
      expect(capturedValues).toEqual([ADDRESS, BAG]);
    });

    test(`${route} asked with a pand id: no home is named`, async () => {
      queryRows = [RISK_ROW];
      await product.request(`/${route}/${BAG}`);
      expect(capturedValues).toEqual([null, BAG]);
    });
  }

  test("a bare 16-digit address is the same home as its full BAG id", async () => {
    queryQueue = [[{ building_id: BAG }], [RISK_ROW]];
    await product.request(`/risk/0599200000654061`);
    expect(capturedValues).toEqual([ADDRESS, BAG]);
  });

  test("a bare 15-digit address gets its leading zero back", async () => {
    queryQueue = [[{ building_id: BAG }], [RISK_ROW]];
    await product.request(`/risk/599200000654061`);
    expect(capturedValues).toEqual([ADDRESS, BAG]);
  });

  test("an address written in lower case and with a space is the same home", async () => {
    queryQueue = [[{ building_id: BAG }], [RISK_ROW]];
    await product.request(`/risk/${encodeURIComponent("nl.imbag.nummeraanduiding. 0599200000654061")}`);
    expect(capturedValues).toEqual([ADDRESS, BAG]);
  });

  test("the value comes back as the database gave it, null included", async () => {
    queryQueue = [[{ building_id: BAG }], [{ ...RISK_ROW, restorationCostsResidence: 31667 }]];
    let res = await product.request(`/risk/${ADDRESS}`);
    expect(((await res.json()) as Record<string, unknown>).restorationCostsResidence).toBe(31667);
    queryRows = [{ ...RISK_ROW, restorationCostsResidence: null }];
    res = await product.request(`/risk/${BAG}`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.restorationCostsResidence).toBeNull();
    expect(body.restorationCosts).toBe(95000);
  });

  test("light does not read the share view: it reports one verdict and no costs", async () => {
    queryRows = [{ drystandRisk: "c", drystandRiskReliability: "established" }];
    await product.request(`/light/${BAG}`);
    expect(capturedQuery).not.toContain("residence_cost_share");
    expect(capturedQuery).not.toContain("restorationCostsResidence");
  });
});

// FunderMapsWorker#158: since the area rekey neighborhoodId is the CBS buurtcode
// itself. neighborhoodCode is its twin: the same value, kept for compatibility
// until the next API version.
describe("GET /analysis/:id — neighborhoodId and its twin neighborhoodCode", () => {
  const ANALYSIS_ROW = {
    buildingId: BAG,
    neighborhoodId: "BU05990110",
    neighborhoodCode: "BU05990110",
    foundationType: "wood",
  };

  test("returns the same CBS code in neighborhoodId and neighborhoodCode", async () => {
    queryRows = [ANALYSIS_ROW];
    const res = await product.request(`/analysis/${BAG}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.neighborhoodId).toBe(ANALYSIS_ROW.neighborhoodId);
    expect(body.neighborhoodCode).toBe("BU05990110");
  });

  test("selects both keys, the code from geocoder.neighborhood by the row's own neighborhood_id", async () => {
    queryRows = [ANALYSIS_ROW];
    await product.request(`/analysis/${BAG}`);
    expect(capturedQuery).toContain('AS "neighborhoodId"');
    expect(capturedQuery).toContain('AS "neighborhoodCode"');
    expect(capturedQuery).toContain("FROM geocoder.neighborhood n WHERE n.id = m.neighborhood_id");
    expect(capturedQuery).toContain("FROM data.model_risk_static m");
    expect(capturedQuery).toContain("WHERE building_id =");
  });
});

// Laixer/FunderMapsStudio#28: a building can have several damage causes. The
// product returns the model's own list next to the single value, and never
// looks one up on a report's sample.
describe("GET /analysis/:id — damageCauses, the list next to damageCause", () => {
  test("returns the list as the row holds it, the main cause first", async () => {
    queryRows = [{ buildingId: BAG, damageCause: "drystand", damageCauses: ["drystand", "negative_cling"] }];
    const res = await product.request(`/analysis/${BAG}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.damageCause).toBe("drystand");
    expect(body.damageCauses).toEqual(["drystand", "negative_cling"]);
  });

  test("a building without a cause has an empty list, not null and not a missing key", async () => {
    queryRows = [{ buildingId: BAG, damageCause: null, damageCauses: [] }];
    const body = (await (await product.request(`/analysis/${BAG}`)).json()) as Record<string, unknown>;
    expect(body.damageCause).toBeNull();
    expect(body.damageCauses).toEqual([]);
  });

  test("selects the list from the model's own record, with the single cause as what it holds today", async () => {
    queryRows = [{ buildingId: BAG }];
    await product.request(`/analysis/${BAG}`);
    expect(capturedQuery).toContain('AS "damageCause"');
    expect(capturedQuery).toContain('AS "damageCauses"');
    expect(capturedQuery).toContain("to_jsonb(m) -> 'damage_cause_list'");
    expect(capturedQuery).toContain("jsonb_build_array(m.damage_cause)");
    expect(capturedQuery).toContain("FROM data.model_risk_static m");
  });

  test("never reads a report's sample for it", async () => {
    queryRows = [{ buildingId: BAG }];
    await product.request(`/analysis/${BAG}`);
    expect(capturedQuery).not.toContain("inquiry_sample");
    expect(capturedQuery).not.toContain("report.");
  });

  test("risk, the subset for valuation chains, does not carry it", async () => {
    queryRows = [{ buildingId: BAG }];
    await product.request(`/risk/${BAG}`);
    expect(capturedQuery).not.toContain("damageCause");
  });
});

// Issue Laixer/FunderMaps#1010: /light is the single verdict and nothing
// else. restorationCosts and drystandRisk were dropped from the response;
// the component risks stay in the SQL only as computeOverallRisk inputs.
describe("GET /light/:id", () => {
  const LIGHT_ROW = {
    drystandRisk: "c",
    drystandRiskReliability: "established",
    bioInfectionRisk: "b",
    bioInfectionRiskReliability: "established",
    dewateringDepthRisk: "a",
    dewateringDepthRiskReliability: "indicative",
    recoveryType: "table",
  };

  test("response carries exactly overallRisk + overallRiskReliability", async () => {
    queryRows = [LIGHT_ROW];
    const res = await product.request(`/light/${BAG}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["overallRisk", "overallRiskReliability"]);
    // recoveryType set → forced to a, established.
    expect(body).toEqual({ overallRisk: "a", overallRiskReliability: "established" });
  });

  test("restoration_costs is no longer selected; component risks still are", async () => {
    queryRows = [LIGHT_ROW];
    await product.request(`/light/${BAG}`);
    expect(capturedQuery).not.toContain("restoration_costs");
    expect(capturedQuery).toContain('AS "drystandRisk"');
    expect(capturedQuery).toContain('AS "bioInfectionRisk"');
    expect(capturedQuery).toContain('AS "dewateringDepthRisk"');
  });

  // The worst letter wins (Laixer/FunderMapsStudio#102), and the
  // unclassified risk counts with the reliability of its source.
  const light = async (row: Record<string, unknown>) => {
    queryRows = [row];
    const res = await product.request(`/light/${BAG}`);
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  const NO_RECOVERY = { ...LIGHT_ROW, recoveryType: null };

  test("the source of the unclassified risk is read beside the model row", async () => {
    await light(NO_RECOVERY);
    expect(capturedQuery).toContain("data.model_risk_static_source");
    expect(capturedQuery).toContain('AS "unclassifiedSource"');
    expect(capturedQuery).toContain("WHERE m.building_id =");
  });

  test("without an unclassified risk the worst component letter is the answer", async () => {
    expect(await light(NO_RECOVERY)).toEqual({ overallRisk: "c", overallRiskReliability: "established" });
  });

  test("a worse unclassified risk from research wins, as established", async () => {
    expect(await light({ ...NO_RECOVERY, unclassifiedRisk: "e", unclassifiedSource: "research" })).toEqual({
      overallRisk: "e",
      overallRiskReliability: "established",
    });
  });

  test("a worse unclassified risk from the block wins, as cluster", async () => {
    expect(await light({ ...NO_RECOVERY, unclassifiedRisk: "d", unclassifiedSource: "cluster" })).toEqual({
      overallRisk: "d",
      overallRiskReliability: "cluster",
    });
  });

  test("a worse unclassified risk without a known source wins, as indicative", async () => {
    expect(await light({ ...NO_RECOVERY, unclassifiedRisk: "d", unclassifiedSource: null })).toEqual({
      overallRisk: "d",
      overallRiskReliability: "indicative",
    });
  });

  test("the reliability the model gives the unclassified risk goes before its source", async () => {
    expect(
      await light({
        ...NO_RECOVERY,
        unclassifiedRisk: "d",
        unclassifiedSource: "quickscan",
        unclassifiedRiskReliability: "indicative",
      }),
    ).toEqual({ overallRisk: "d", overallRiskReliability: "indicative" });
    expect(
      await light({
        ...NO_RECOVERY,
        unclassifiedRisk: "d",
        unclassifiedSource: "research_bound",
        unclassifiedRiskReliability: "established",
      }),
    ).toEqual({ overallRisk: "d", overallRiskReliability: "established" });
  });

  test("a model without that reliability (null): the source decides, as before", async () => {
    expect(
      await light({
        ...NO_RECOVERY,
        unclassifiedRisk: "d",
        unclassifiedSource: "quickscan",
        unclassifiedRiskReliability: null,
      }),
    ).toEqual({ overallRisk: "d", overallRiskReliability: "established" });
  });

  test("that reliability is never read as a column: the source view of an older model has none", async () => {
    await light(NO_RECOVERY);
    expect(capturedQuery).toContain("to_jsonb(s) ->> 'unclassified_risk_reliability'");
    expect(capturedQuery).not.toContain("s.unclassified_risk_reliability");
  });

  test("a better unclassified risk does not lower the answer", async () => {
    expect(await light({ ...NO_RECOVERY, unclassifiedRisk: "a", unclassifiedSource: "research" })).toEqual({
      overallRisk: "c",
      overallRiskReliability: "established",
    });
  });

  test("on the same letter the more reliable component gives the reliability", async () => {
    expect(
      await light({
        ...NO_RECOVERY,
        drystandRisk: "d",
        drystandRiskReliability: "indicative",
        unclassifiedRisk: "d",
        unclassifiedSource: "quickscan",
      }),
    ).toEqual({ overallRisk: "d", overallRiskReliability: "established" });
  });
});

// Issue Laixer/FunderMapsApi#140: `resource` = signed link to the source
// document. Rule A: freshness == the endpoint's data window (3 y / 5 y), so
// there is no "document too old" case to test — if the row is served, the
// link is there. No document on file → the key is ABSENT, never null.
describe("research endpoints — source document `resource` (#140)", () => {
  const DOC = "8286ef68-9217-4508-b9e2-6d3e9c5a18da.pdf";
  const RESEARCH_ROW = {
    buildingId: BAG,
    inquiryId: 4711,
    inquiryType: "foundation_research",
    documentDate: "2024-03-01",
    validUntil: "2029-03-01",
    documentFile: DOC,
    settlementSpeed: "small",
    skewedParallelFacade: null,
    skewedPerpendicularFacade: null,
    facadeCrack: "nil",
    overallQuality: "mediocre",
    recoveryAdvised: true,
    enforcementTerm: "term510",
    contractor: "Bureau X",
    facadeScanRisk: null,
  };

  // Studio #27: a private rapportage only for a key of the organisation that owns it; without a tenant, shared only.
  test("the research query serves a private rapportage only to its owner's key", async () => {
    for (const path of [`/foundation-research/${BAG}`, `/facade_scan/${BAG}`]) {
      queryRows = [RESEARCH_ROW];
      await product.request(path);
      expect(capturedQuery).toContain("AND (i.access_policy IS DISTINCT FROM 'private' OR i.data_owner_organization_id = ");
      expect(capturedQuery).toContain("::uuid)");
      // no auth context here, so no tenant: the owner test compares with NULL and only shared rows pass
      expect(capturedValues).toContain(null);
    }
  });

  test("the research query selects document_file", async () => {
    queryRows = [RESEARCH_ROW];
    await product.request(`/foundation-research/${BAG}`);
    expect(capturedQuery).toContain('i.document_file AS "documentFile"');
    expect(capturedQuery).toContain("FROM report.inquiry i");
  });

  test("foundation-research: document on file → resource with a 1 h presigned URL", async () => {
    queryRows = [RESEARCH_ROW];
    const res = await product.request(`/foundation-research/${BAG}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.resource).toBeDefined();
    const resource = body.resource as { url: string; expiresAt: string; mediaType: string };
    const url = new URL(resource.url);
    expect(url.pathname).toBe(`/fundermaps/inquiry-report/${DOC}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(resource.mediaType).toBe("application/pdf");
    expect(Date.parse(resource.expiresAt)).toBeGreaterThan(Date.now());
    // The storage name itself is never exposed as a top-level field.
    expect("documentFile" in body).toBe(false);
  });

  test("facade_scan: document on file → resource present", async () => {
    queryRows = [{ ...RESEARCH_ROW, inquiryType: "facade_scan", facadeScanRisk: "c" }];
    const res = await product.request(`/facade_scan/${BAG}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.facadeScanRisk).toBe("c");
    expect((body.resource as { url: string }).url).toContain(`inquiry-report/${DOC}`);
    expect("documentFile" in body).toBe(false);
  });

  test("no document on file → `resource` key is omitted entirely (not null)", async () => {
    for (const documentFile of [null, "", "file"]) {
      queryRows = [{ ...RESEARCH_ROW, documentFile }];
      const fr = await product.request(`/foundation-research/${BAG}`);
      expect(fr.status).toBe(200);
      const frBody = (await fr.json()) as Record<string, unknown>;
      expect("resource" in frBody).toBe(false);

      queryRows = [{ ...RESEARCH_ROW, documentFile, inquiryType: "facade_scan" }];
      const fs = await product.request(`/facade_scan/${BAG}`);
      expect(fs.status).toBe(200);
      const fsBody = (await fs.json()) as Record<string, unknown>;
      expect("resource" in fsBody).toBe(false);
    }
  });

  test("the rest of the contract is unchanged by the new field", async () => {
    queryRows = [RESEARCH_ROW];
    const res = await product.request(`/foundation-research/${BAG}`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      [
        "buildingId",
        "inquiryId",
        "inquiryType",
        "documentDate",
        "validUntil",
        "settlementSpeed",
        "skewedParallelFacade",
        "skewedPerpendicularFacade",
        "facadeCrack",
        "overallQuality",
        "recoveryAdvised",
        "enforcementTerm",
        "contractor",
        "resource",
      ].sort(),
    );
  });
});
