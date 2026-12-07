import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CERTIFICATE_REVIEW_TITLE, planCertificateUploadMerge } from "../lib/certificate-row-plan";
import { applyCertificateReads, type CertificateRead } from "../lib/cert-text";
import { certificationDocumentSourceRef } from "../lib/certification-profile-utils";
import {
  diverProfilePayloadSchema,
  formatProfileZodError,
  profileSaveErrorMessage,
  salvageCertificationInputs,
} from "../lib/diver-profile";

const CV_BATCH = "11111111-1111-4111-8111-111111111111";
const FILE_PATH = "diver-1/certs/merged_character_certificate.pdf";
const FILE_REF = certificationDocumentSourceRef(FILE_PATH);

function read(name: string, page: number): CertificateRead {
  return {
    name,
    issuing_body: null,
    cert_number: null,
    issue_date: null,
    expiry_date: null,
    excerpt: name,
    source: "pdf-text",
    unreadable: false,
    page,
  };
}

function profileRow() {
  return {
    headline: "Commercial diver",
    bio: "Offshore diver",
    location: "Bergen",
    phone: null,
    mobilization_notice: "1 week",
    availability_status: "available",
    sat_hours: 0,
    dive_hours: 0,
    polished_cv_markdown: "# Commercial diver",
    polished_cv_json: {
      full_name: "Gaurav Singh",
      experiences: [],
      certifications: [],
      references: [],
    },
    ambassador_public_headline: null,
    ambassador_short_bio: null,
    ambassador_key_highlights: [],
    headline_source: "ai",
    headline_source_ref: null,
    bio_source: "ai",
    bio_source_ref: null,
    import_batch_id: CV_BATCH,
    profile_status: "draft",
    published_at: null,
    cv_last_processed_at: "2026-12-06T17:19:00.000Z",
    last_verified_at: null,
    verified: false,
    updated_at: "2026-12-06T17:19:00.000Z",
  };
}

type CertRow = {
  id: string;
  diver_id: string;
  name: string;
  issue_date: string | null;
  expiry_date: string | null;
  expiry_confirmed: boolean;
  no_expiry: boolean | null;
  cert_number: string | null;
  issuing_body: string | null;
  source: string;
  source_ref: string | null;
  sort_order: number;
  import_batch_id: string | null;
};

function storedCert(id: string, name: string, sourceRef: string): CertRow {
  return {
    id,
    diver_id: "diver-1",
    name,
    issue_date: null,
    expiry_date: null,
    expiry_confirmed: false,
    no_expiry: null,
    cert_number: null,
    issuing_body: null,
    source: "ai",
    source_ref: sourceRef,
    sort_order: 0,
    import_batch_id: CV_BATCH,
  };
}

/**
 * In-memory diver_certifications. A full-table delete (the old replace-all save)
 * throws, so a test that rewrites every row fails here.
 */
function fakeDb(certs: CertRow[]) {
  const wipes: string[] = [];
  const profile = profileRow();
  return {
    wipes,
    certs,
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let op: "select" | "insert" | "update" | "delete" = "select";
      let payload: unknown;
      let done = false;
      let cached: { data: unknown; error: { message: string } | null } = { data: null, error: null };
      const api = {
        select() {
          return api;
        },
        insert(row: unknown) {
          op = "insert";
          payload = row;
          return api;
        },
        update(row: unknown) {
          op = "update";
          payload = row;
          return api;
        },
        delete() {
          op = "delete";
          return api;
        },
        eq(column: string, value: unknown) {
          filters[column] = value;
          return api;
        },
        order() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle() {
          const result = exec();
          const data = Array.isArray(result.data) ? (result.data[0] ?? null) : result.data;
          return Promise.resolve({ data, error: result.error });
        },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(exec()).then(resolve, reject);
        },
      };

      function exec() {
        if (done) return cached;
        done = true;
        if (op === "select") {
          if (table === "diver_profiles") cached = { data: profile, error: null };
          else if (table === "diver_experiences" || table === "diver_references") cached = { data: [], error: null };
          else if (table === "users") cached = { data: { full_name: "Gaurav Singh" }, error: null };
          else if (table === "diver_certifications") {
            const rows = certs
              .filter((row) => !filters.diver_id || row.diver_id === filters.diver_id)
              .slice()
              .sort((left, right) => right.sort_order - left.sort_order);
            cached = { data: rows, error: null };
          } else cached = { data: [], error: null };
          return cached;
        }
        if (op === "insert" && table === "diver_certifications") {
          const rows = Array.isArray(payload) ? payload : [payload];
          for (const item of rows) {
            const row = item as Partial<CertRow>;
            certs.push({
              id: `inserted-${certs.length + 1}`,
              diver_id: String(row.diver_id ?? "diver-1"),
              name: String(row.name ?? ""),
              issue_date: row.issue_date ?? null,
              expiry_date: row.expiry_date ?? null,
              expiry_confirmed: row.expiry_confirmed ?? false,
              no_expiry: row.no_expiry ?? null,
              cert_number: row.cert_number ?? null,
              issuing_body: row.issuing_body ?? null,
              source: row.source ?? "ai",
              source_ref: row.source_ref ?? null,
              sort_order: Number(row.sort_order ?? certs.length),
              import_batch_id: row.import_batch_id ?? null,
            });
          }
          cached = { data: null, error: null };
          return cached;
        }
        if (op === "update" && table === "diver_certifications") {
          const row = certs.find((item) => item.id === filters.id && item.diver_id === filters.diver_id);
          if (row) Object.assign(row, payload);
          cached = { data: null, error: null };
          return cached;
        }
        if (op === "delete" && table === "diver_certifications") {
          if (!filters.id) {
            wipes.push("diver_certifications");
            throw new Error("certificate upload deleted every certification row");
          }
          const index = certs.findIndex((item) => item.id === filters.id);
          if (index >= 0) certs.splice(index, 1);
          cached = { data: null, error: null };
          return cached;
        }
        if (op === "update" && table === "diver_profiles") {
          Object.assign(profile, payload);
          cached = { data: null, error: null };
          return cached;
        }
        cached = { data: null, error: null };
        return cached;
      }
      return api;
    },
  };
}

const profileBase = {
  headline: "Commercial diver",
  bio: "Offshore diver",
  location: "Bergen",
  mobilization_notice: "1 week",
  availability_status: "available" as const,
  sat_hours: 0,
  dive_hours: 0,
  experiences: [],
  references: [],
};

describe("certificate upload does not multiply existing tickets", () => {
  it("merges a multi-page read into CV tickets instead of inserting a second copy", async () => {
    const certs = [
      storedCert("stcw-1", "STCW", "diver-1/cv/gaurav.pdf"),
      storedCert("bosiet-1", "BOSIET", "diver-1/cv/gaurav.pdf"),
      storedCert("medical-1", "Dive Medical Certificate", "diver-1/cv/gaurav.pdf"),
      storedCert("placeholder-1", CERTIFICATE_REVIEW_TITLE, FILE_REF),
    ];
    const db = fakeDb(certs);
    const reads: CertificateRead[] = [
      ...Array.from({ length: 16 }, (_, index) => read("stcw", index + 1)),
      ...Array.from({ length: 8 }, (_, index) => read("certification", index + 1)),
      ...Array.from({ length: 6 }, (_, index) => read("bosiet", index + 1)),
      ...Array.from({ length: 6 }, (_, index) => read("dive medical certificate", index + 1)),
      read("diver compressed (1)-1", 40),
      read("HUET", 41),
    ];

    const applied = await applyCertificateReads(db as never, "diver-1", reads, "merged_character_certificate.pdf", FILE_PATH, {
      diverFullName: "Gaurav Singh",
    });

    assert.equal(applied.ok, true);
    assert.deepEqual(db.wipes, []);
    const names = certs.map((row) => row.name.trim().toLowerCase());
    assert.equal(names.filter((name) => name === "stcw").length, 1);
    assert.equal(names.filter((name) => name === "bosiet").length, 1);
    assert.equal(names.filter((name) => name === "dive medical certificate").length, 1);
    assert.equal(names.filter((name) => name === "huet").length, 1);
    assert.equal(names.some((name) => name.includes("compressed") || name.includes("(1)")), false);
    assert.equal(names.some((name) => name === "certification"), false);
    assert.equal(certs.length, 4);
    for (const id of ["stcw-1", "bosiet-1", "medical-1"]) {
      const row = certs.find((item) => item.id === id);
      assert.equal(row?.import_batch_id, CV_BATCH);
    }
    assert.equal(
      certs.some((row) => row.import_batch_id === null && row.name.trim().toLowerCase() === "stcw"),
      false,
    );
  });

  it("keeps a renewed ticket with a different expiry as its own row", () => {
    const plan = planCertificateUploadMerge({
      existing: [
        {
          id: "bosiet-2029",
          name: "BOSIET",
          expiry_date: "2029-06-30",
          source_ref: "diver-1/cv/gaurav.pdf",
        },
      ],
      reads: [{ name: "BOSIET", expiry_date: "2030-06-30" }],
      fileSourceRefs: [FILE_REF],
    });
    assert.equal(plan.inserts.length, 1);
    assert.equal(plan.updates.length, 0);
    assert.equal(plan.inserts[0]?.expiry_date, "2030-06-30");
  });
});

describe("invalid certificate entries", () => {
  it("does not surface certifications: Invalid input for a bad entry", () => {
    const parsed = diverProfilePayloadSchema.safeParse({
      ...profileBase,
      certifications: [{ id: null, name: "STCW" }, { name: "BOSIET" }],
    });
    assert.equal(parsed.success, false);
    if (parsed.success) return;
    assert.match(formatProfileZodError(parsed.error), /certifications.*Invalid input/);
    const friendly = profileSaveErrorMessage(parsed.error);
    assert.doesNotMatch(friendly, /Invalid input/);
    assert.match(friendly, /left the certificates already on your profile unchanged/i);
  });

  it("explains a certificate list that is too big without the validator wording", () => {
    const parsed = diverProfilePayloadSchema.safeParse({
      ...profileBase,
      certifications: Array.from({ length: 51 }, (_, index) => ({ name: `Ticket ${index}` })),
    });
    assert.equal(parsed.success, false);
    if (parsed.success) return;
    assert.match(formatProfileZodError(parsed.error), /certifications/);
    const friendly = profileSaveErrorMessage(parsed.error);
    assert.match(friendly, /too many certificates/i);
    assert.doesNotMatch(friendly, /Invalid input|Too big/);
  });

  it("drops blank names instead of storing them as Certification", () => {
    const salvaged = salvageCertificationInputs([
      null,
      { name: "" },
      { name: "   " },
      { id: null, name: "STCW" },
      { id: "json-cert-0", name: "BOSIET" },
    ]);
    assert.deepEqual(
      salvaged.kept.map((item) => item.name),
      ["STCW", "BOSIET"],
    );
    assert.equal(
      salvaged.kept.every((item) => item.id === undefined),
      true,
    );
    assert.ok(salvaged.dropped.some((note) => /no name/i.test(note)));
  });
});
