import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { displayCertificateName } from "../lib/document-names";
import { certificationDocumentSourceRef } from "../lib/certification-profile-utils";
import {
  CERTIFICATE_REVIEW_TITLE,
  certificateFileSourceRefs,
  chooseStoredRowForCertificateRead,
  collapseCertificateReads,
  fileReadIsSingleTicket,
  preferredCertificateTitle,
  sameCertificateTitle,
  type StoredCertificateRow,
} from "../lib/certificate-row-plan";

const filePath = "diver/certs/cert-name-largest.jpg";
const fileRef = certificationDocumentSourceRef(filePath);

describe("certificate file display", () => {
  it("labels a photo and a pdf copy of the same upload as the same Files name", () => {
    assert.equal(displayCertificateName("cert-name-largest.png"), "cert name largest");
    assert.equal(displayCertificateName("cert-name-largest.jpg"), displayCertificateName("cert-name-largest.pdf"));
  });
});

describe("same certificate title", () => {
  it("treats an issuer prefix as the same ticket", () => {
    assert.equal(sameCertificateTitle("BOSIET with CA-EBS", "OPITO BOSIET with CA-EBS"), true);
    assert.equal(sameCertificateTitle("OPITO FOET", "foet"), true);
  });

  it("keeps different tickets apart", () => {
    assert.equal(sameCertificateTitle("BOSIET with CA-EBS", "CSWIP 3.1U"), false);
    assert.equal(sameCertificateTitle("BOSIET", "BOSIET with CA-EBS"), false);
    assert.equal(sameCertificateTitle("IMCA Surface Supplied", "IMCA Surface Supplied (Top Up)"), false);
    assert.equal(sameCertificateTitle("HSE Diver Medical", "HSE Surface Supplied Diver"), false);
    assert.equal(sameCertificateTitle("STCW", "STCW Advanced Fire Fighting"), false);
    assert.equal(sameCertificateTitle("STCW Basic Safety Training", "Helideck Firefighting"), false);
  });

  it("treats short and full STCW Basic Safety Training as one ticket and keeps the full title", () => {
    assert.equal(sameCertificateTitle("STCW", "STCW Basic Safety Training"), true);
    assert.equal(sameCertificateTitle("STCW Basic Safety", "STCW Basic Safety Training"), true);
    assert.equal(preferredCertificateTitle("STCW", "STCW Basic Safety Training"), "STCW Basic Safety Training");
    assert.equal(preferredCertificateTitle("STCW Basic Safety Training", "STCW"), "STCW Basic Safety Training");
    const collapsed = collapseCertificateReads([
      { name: "STCW", cert_number: "EX-TEST-0301", expiry_date: "2030-01-01" },
      { name: "STCW Basic Safety Training", cert_number: "EX-TEST-0301" },
    ]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0]?.name, "STCW Basic Safety Training");
    assert.equal(collapsed[0]?.expiry_date, "2030-01-01");
    const renewed = collapseCertificateReads([
      { name: "STCW", expiry_date: "2028-01-01" },
      { name: "STCW Basic Safety Training", expiry_date: "2030-01-01" },
    ]);
    assert.equal(renewed.length, 2);
  });
});

describe("one upload, one certificate row", () => {
  const chatBosiet: StoredCertificateRow = {
    id: "chat-2029",
    name: "BOSIET with CA-EBS",
    expiry_date: "2029-06-30",
    source_ref: "source: web-chat",
  };
  const placeholder: StoredCertificateRow = {
    id: "placeholder",
    name: CERTIFICATE_REVIEW_TITLE,
    source_ref: fileRef,
  };

  it("updates the file placeholder and leaves an older chat row alone", () => {
    const refs = new Set(certificateFileSourceRefs(filePath));
    const fileRows = [chatBosiet, placeholder].filter((row) => row.source_ref && refs.has(row.source_ref));
    assert.deepEqual(fileRows.map((row) => row.id), ["placeholder"]);
    const chosen = chooseStoredRowForCertificateRead({
      fileRows,
      read: { name: "BOSIET with CA-EBS", expiry_date: "2030-06-30", cert_number: "EX-TEST-0001" },
      singleTicket: true,
    });
    assert.equal(chosen?.id, "placeholder");
  });

  it("collapses a dated title and an undated issuer-prefixed title into one read", () => {
    const collapsed = collapseCertificateReads([
      { name: "OPITO BOSIET with CA-EBS" },
      {
        name: "BOSIET with CA-EBS",
        expiry_date: "2030-06-30",
        issue_date: "2026-06-30",
        cert_number: "EX-TEST-0001",
      },
    ]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0]?.name, "BOSIET with CA-EBS");
    assert.equal(collapsed[0]?.expiry_date, "2030-06-30");
    assert.equal(fileReadIsSingleTicket(collapsed), true);
    assert.equal(
      preferredCertificateTitle("OPITO BOSIET with CA-EBS", "BOSIET with CA-EBS"),
      "BOSIET with CA-EBS",
    );
  });

  it("updates the row the first read just filled when the second title is the same ticket", () => {
    const afterFirst: StoredCertificateRow = {
      id: "placeholder",
      name: "OPITO BOSIET with CA-EBS",
      source_ref: fileRef,
    };
    const chosen = chooseStoredRowForCertificateRead({
      fileRows: [afterFirst],
      read: { name: "BOSIET with CA-EBS", expiry_date: "2030-06-30", cert_number: "EX-TEST-0001" },
      singleTicket: true,
    });
    assert.equal(chosen?.id, "placeholder");
    assert.equal(preferredCertificateTitle(afterFirst.name, "BOSIET with CA-EBS"), "BOSIET with CA-EBS");
  });

  it("keeps a second real certificate in the same file", () => {
    const fileRows: StoredCertificateRow[] = [
      { id: "bosiet", name: "BOSIET with CA-EBS", expiry_date: "2030-06-30", source_ref: fileRef },
    ];
    assert.equal(
      chooseStoredRowForCertificateRead({
        fileRows,
        read: { name: "CSWIP 3.1U", expiry_date: "2028-03-31" },
        singleTicket: false,
      }),
      null,
    );
    assert.equal(
      fileReadIsSingleTicket([
        { name: "BOSIET with CA-EBS", expiry_date: "2030-06-30" },
        { name: "CSWIP 3.1U", expiry_date: "2028-03-31" },
      ]),
      false,
    );
    assert.equal(
      fileReadIsSingleTicket([
        { name: "BOSIET with CA-EBS", expiry_date: "2030-06-30" },
        { name: "Example Safety Training Centre" },
      ]),
      true,
    );
    assert.equal(
      fileReadIsSingleTicket([
        { name: "Escape chute certificate" },
        { name: "Norwegian competence approval" },
      ]),
      false,
    );
    assert.equal(
      fileReadIsSingleTicket([
        { name: "STCW Basic Safety Training", cert_number: "EX-TEST-0301" },
        { name: "Helideck Firefighting", cert_number: "EX-TEST-0302" },
      ]),
      false,
    );
  });

  it("does not merge two copies of a ticket that expire on different days", () => {
    const collapsed = collapseCertificateReads([
      { name: "BOSIET with CA-EBS", expiry_date: "2029-06-30" },
      { name: "BOSIET with CA-EBS", expiry_date: "2030-06-30" },
    ]);
    assert.equal(collapsed.length, 2);
  });

  it("matches a photo to the pdf copy that used to be stored beside it", () => {
    const refs = new Set(certificateFileSourceRefs(filePath));
    const pdfRef = certificationDocumentSourceRef("diver/certs/cert-name-largest.pdf");
    assert.equal(refs.has(fileRef), true);
    assert.equal(refs.has(pdfRef), true);
    const row: StoredCertificateRow = {
      id: "from-photo",
      name: "BOSIET with CA-EBS",
      expiry_date: "2030-06-30",
      source_ref: fileRef,
    };
    assert.equal(
      chooseStoredRowForCertificateRead({
        fileRows: [row],
        read: { name: "OPITO BOSIET with CA-EBS" },
        singleTicket: true,
      })?.id,
      "from-photo",
    );
  });

  it("stores ten files as ten separate rows", () => {
    const names = Array.from({ length: 10 }, (_, index) => `ticket-${index}.pdf`);
    const chosen = names.map((name, index) => {
      const path = `diver/certs/${name}`;
      const ref = certificationDocumentSourceRef(path);
      return chooseStoredRowForCertificateRead({
        fileRows: [{ id: `row-${index}`, name: CERTIFICATE_REVIEW_TITLE, source_ref: ref }],
        read: { name: index % 2 === 0 ? "BOSIET with CA-EBS" : "CSWIP 3.1U" },
        singleTicket: true,
      });
    });
    assert.deepEqual(
      chosen.map((row) => row?.id),
      names.map((_, index) => `row-${index}`),
    );
  });
});
