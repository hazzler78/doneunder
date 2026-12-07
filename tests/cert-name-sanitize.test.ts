import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  certificationNameForStorage,
  certificationNameMatchesDiver,
  isPersonCertificateTitle,
  resolveCertificateTitle,
  sanitizeParsedCertificationName,
} from "../lib/cert-text";

const HAKAN = "Håkan Gustafsson";

describe("sanitizeParsedCertificationName", () => {
  it("replaces a diver name with an inferred ticket title", () => {
    const name = sanitizeParsedCertificationName("Antonio Garcia", "HSE Diver Medical", "Antonio Garcia");
    assert.match(name, /medical/i);
    assert.doesNotMatch(name, /Antonio/i);
  });

  it("matches diver full names on cert rows", () => {
    assert.equal(certificationNameMatchesDiver("Gareth Darrin Middleton", "Gareth Darrin Middleton"), true);
    assert.equal(certificationNameMatchesDiver("IMCA Diver", "Gareth Darrin Middleton"), false);
  });
});

describe("resolveCertificateTitle", () => {
  it("keeps real certificate titles", () => {
    for (const title of ["BOSIET with CA-EBS", "CSWIP 3.1U", "Offshore Medical", "IMCA Surface Supplied (Top Up)"]) {
      const resolved = resolveCertificateTitle({ name: title, diverFullName: HAKAN });
      assert.equal(resolved.title, title);
      assert.equal(resolved.rejectedPersonName, false);
    }
  });

  it("does not save an accented holder name when the page text has the certificate", () => {
    const resolved = resolveCertificateTitle({
      name: HAKAN,
      excerpt: "This is to certify that Håkan Gustafsson has completed BOSIET with CA-EBS",
      issuingBody: "OPITO",
      diverFullName: HAKAN,
      fallbackName: "scan.pdf",
    });
    assert.equal(resolved.title, "BOSIET with CA-EBS");
    assert.equal(resolved.rejectedPersonName, true);
    assert.equal(isPersonCertificateTitle(resolved.title, HAKAN), false);
  });

  it("rejects a surname, including a one-letter OCR slip, and uses the certificate type", () => {
    const resolved = resolveCertificateTitle({
      name: "Gustavsson",
      excerpt: "CSWIP 3.1U Underwater Inspector",
      issuingBody: "TWI",
      diverFullName: HAKAN,
      fallbackName: "cswip.jpg",
    });
    assert.equal(resolved.title, "CSWIP 3.1U");
    assert.match(resolved.title, /CSWIP/);
    assert.doesNotMatch(resolved.title, /Gustav/);
  });

  it("treats a spelling variant of the full name as the holder", () => {
    const resolved = resolveCertificateTitle({
      name: "Håkan Gustavsson",
      issuingBody: "Offshore Medical",
      diverFullName: HAKAN,
    });
    assert.equal(resolved.title, "Offshore Medical");
    assert.equal(resolved.rejectedPersonName, true);
  });

  it("does not use a download filename as the certificate title", () => {
    const fallback = "Diver_Gaurav_CV_compressed (1)-1.pdf";
    const fromEmpty = resolveCertificateTitle({ name: "", fallbackName: fallback, diverFullName: "Gaurav Singh" });
    assert.equal(fromEmpty.title, "");
    const fromFile = resolveCertificateTitle({
      name: "diver compressed (1)-1",
      fallbackName: fallback,
      diverFullName: "Gaurav Singh",
    });
    assert.equal(fromFile.title, "");
    assert.doesNotMatch(`${fromEmpty.title} ${fromFile.title}`, /compressed|gaurav|\(1\)/i);
  });

  it("falls back to a certificate-like filename", () => {
    const resolved = resolveCertificateTitle({
      name: HAKAN,
      fallbackName: "BOSIET with CA-EBS.pdf",
      diverFullName: HAKAN,
    });
    assert.equal(resolved.title, "BOSIET with CA-EBS");
  });

  it("asks for the certificate name instead of using the issuer", () => {
    const resolved = resolveCertificateTitle({
      name: HAKAN,
      issuingBody: "OPITO",
      fallbackName: "IMG_4521.jpg",
      diverFullName: HAKAN,
    });
    assert.match(resolved.title, /needs title review/i);
    assert.equal(resolved.needsReview, true);
    assert.equal(resolved.rejectedPersonName, true);
    assert.match(resolved.reviewNote ?? "", /person's name/i);
    assert.doesNotMatch(resolved.title, /OPITO|Håkan|Gustaf/);
    assert.doesNotMatch(resolved.reviewNote ?? "", /OPITO/);
  });

  it("flags a review title instead of storing the holder when nothing else is printed", () => {
    const resolved = resolveCertificateTitle({
      name: "Håkan Gustafsson",
      fallbackName: "IMG_4521.jpg",
      diverFullName: HAKAN,
    });
    assert.match(resolved.title, /needs title review/i);
    assert.equal(resolved.needsReview, true);
    assert.equal(isPersonCertificateTitle(resolved.title, HAKAN), false);
  });

  it("strips the holder when the model glued the name onto the certificate title", () => {
    const resolved = resolveCertificateTitle({
      name: "Håkan Gustafsson BOSIET with CA-EBS",
      diverFullName: HAKAN,
    });
    assert.equal(resolved.title, "BOSIET with CA-EBS");
    assert.equal(resolved.rejectedPersonName, true);
  });
});

describe("certificationNameForStorage", () => {
  it("refuses to store a bare person name from chat", () => {
    const stored = certificationNameForStorage({ name: HAKAN, diverFullName: HAKAN });
    assert.ok("error" in stored);
    if ("error" in stored) assert.match(stored.error, /person's name/i);
  });

  it("stores the certificate type when the issuer line contains it", () => {
    const stored = certificationNameForStorage({
      name: "Gustavsson",
      issuingBody: "TWI CSWIP 3.1U",
      diverFullName: HAKAN,
    });
    assert.ok("name" in stored);
    if ("name" in stored) assert.equal(stored.name, "CSWIP 3.1U");
  });
});

const HERMES = "Hermes Demo";
const ACADEMY = "Example Offshore Academy";

describe("certificate vocabulary is not a person's name", () => {
  const titles = [
    "Helideck Firefighting",
    "Fire Fighting",
    "Basic Safety",
    "Safety Training",
    "Medical Awareness",
    "Sea Survival",
    "Helideck",
    "Offshore Safety",
    "First Aid",
    "Training Certificate",
  ];

  for (const title of titles) {
    it(`keeps "${title}"`, () => {
      assert.equal(isPersonCertificateTitle(title, HERMES, HERMES), false);
      assert.equal(isPersonCertificateTitle(title), false);
      const resolved = resolveCertificateTitle({
        name: title,
        issuingBody: ACADEMY,
        holderName: HERMES,
        diverFullName: HERMES,
        excerpt: `${title}. Holder ${HERMES}. Issued by ${ACADEMY}.`,
      });
      assert.equal(resolved.title, title);
      assert.equal(resolved.rejectedPersonName, false);
      assert.equal(resolved.needsReview, false);
      assert.equal(resolved.reviewNote, null);
      assert.doesNotMatch(resolved.title, /academy/i);
    });
  }

  it("keeps Helideck Firefighting when the model also put that phrase in holder_name", () => {
    assert.equal(isPersonCertificateTitle("Helideck Firefighting", HERMES, "Helideck Firefighting"), false);
    const resolved = resolveCertificateTitle({
      name: "Helideck Firefighting",
      issuingBody: ACADEMY,
      holderName: "Helideck Firefighting",
      diverFullName: HERMES,
    });
    assert.equal(resolved.title, "Helideck Firefighting");
  });

  it("does not use the issuing body when the title really is the holder", () => {
    const resolved = resolveCertificateTitle({
      name: HERMES,
      issuingBody: ACADEMY,
      holderName: HERMES,
      diverFullName: HERMES,
      certNumber: "EX-TEST-0302",
    });
    assert.match(resolved.title, /needs title review/i);
    assert.equal(resolved.needsReview, true);
    assert.equal(resolved.rejectedPersonName, true);
    assert.match(resolved.reviewNote ?? "", /person's name/i);
    assert.match(resolved.reviewNote ?? "", /confirm|tell me the certificate name/i);
    assert.doesNotMatch(resolved.title, /academy|example/i);
    assert.doesNotMatch(resolved.reviewNote ?? "", /Example Offshore Academy/);
  });

  it("matches the holder printed on the document when the profile name is absent", () => {
    const resolved = resolveCertificateTitle({
      name: HERMES,
      issuingBody: ACADEMY,
      holderName: HERMES,
    });
    assert.match(resolved.title, /needs title review/i);
    assert.doesNotMatch(resolved.title, /academy/i);
    assert.equal(isPersonCertificateTitle(HERMES, null, HERMES), true);
  });

  it("does not rewrite a different person's name into the issuing body", () => {
    const resolved = resolveCertificateTitle({
      name: "Jane Smith",
      issuingBody: ACADEMY,
      holderName: HERMES,
      diverFullName: HERMES,
    });
    assert.equal(resolved.title, "Jane Smith");
    assert.equal(resolved.needsReview, false);
    assert.doesNotMatch(resolved.title, /academy/i);
  });

  it("still refuses a person-shaped title when nobody to compare is known", () => {
    assert.equal(isPersonCertificateTitle("Jane Smith"), true);
    const resolved = resolveCertificateTitle({
      name: "Jane Smith",
      issuingBody: ACADEMY,
    });
    assert.match(resolved.title, /needs title review/i);
    assert.doesNotMatch(resolved.title, /academy/i);
  });

  it("does not store the issuing body when that is the only title", () => {
    const resolved = resolveCertificateTitle({
      name: ACADEMY,
      issuingBody: ACADEMY,
      holderName: HERMES,
      diverFullName: HERMES,
      excerpt: `This is to certify that ${HERMES} has completed the course.`,
    });
    assert.match(resolved.title, /needs title review/i);
    assert.equal(resolved.needsReview, true);
    assert.match(resolved.reviewNote ?? "", /issuing body/i);
    assert.doesNotMatch(resolved.title, /academy/i);
  });
});

describe("STCW Basic Safety Training title", () => {
  it("keeps the full title", () => {
    const resolved = resolveCertificateTitle({
      name: "STCW Basic Safety Training",
      issuingBody: ACADEMY,
      holderName: HERMES,
      diverFullName: HERMES,
      certNumber: "EX-TEST-0301",
    });
    assert.equal(resolved.title, "STCW Basic Safety Training");
    assert.equal(resolved.rejectedPersonName, false);
    assert.equal(resolved.needsReview, false);
  });

  it("expands a short STCW read when the page text has the full title", () => {
    const resolved = resolveCertificateTitle({
      name: "STCW",
      excerpt: "STCW Basic Safety Training. Certificate number EX-TEST-0301. Holder Hermes Demo.",
      issuingBody: "Example Maritime College",
      holderName: HERMES,
      diverFullName: HERMES,
    });
    assert.equal(resolved.title, "STCW Basic Safety Training");
  });

  it("does not expand a different STCW course", () => {
    const resolved = resolveCertificateTitle({
      name: "STCW Advanced Fire Fighting",
      excerpt: "STCW Advanced Fire Fighting",
      diverFullName: HERMES,
      holderName: HERMES,
    });
    assert.equal(resolved.title, "STCW Advanced Fire Fighting");
  });
});
