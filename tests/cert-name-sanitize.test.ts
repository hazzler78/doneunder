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

  it("falls back to a certificate-like filename", () => {
    const resolved = resolveCertificateTitle({
      name: HAKAN,
      fallbackName: "BOSIET with CA-EBS.pdf",
      diverFullName: HAKAN,
    });
    assert.equal(resolved.title, "BOSIET with CA-EBS");
  });

  it("falls back to the issuer when no certificate type can be read", () => {
    const resolved = resolveCertificateTitle({
      name: HAKAN,
      issuingBody: "OPITO",
      fallbackName: "IMG_4521.jpg",
      diverFullName: HAKAN,
    });
    assert.equal(resolved.title, "OPITO");
    assert.equal(resolved.needsReview, true);
    assert.match(resolved.reviewNote ?? "", /person's name/i);
    assert.doesNotMatch(resolved.title, /Håkan|Gustaf/);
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

  it("keeps a multi-word course title instead of the issuer", () => {
    for (const title of [
      "HLO Helicopter Landing Officer",
      "Helicopter Landing Officer",
      "Offshore Emergency Response Team",
      "Diver Medical Technician",
    ]) {
      assert.equal(isPersonCertificateTitle(title, "Hermes Demo"), false);
      const resolved = resolveCertificateTitle({
        name: title,
        issuingBody: "Example Offshore Academy",
        excerpt: `has successfully completed ${title}`,
        diverFullName: "Hermes Demo",
        fallbackName: "single-hlo.png",
      });
      assert.equal(resolved.title, title);
      assert.equal(resolved.rejectedPersonName, false);
    }
  });

  it("recovers the HLO course line when the read title is the holder", () => {
    const resolved = resolveCertificateTitle({
      name: "Hermes Demo",
      issuingBody: "Example Offshore Academy",
      excerpt:
        "Example Offshore Academy Hermes Demo has successfully completed HLO Helicopter Landing Officer Date of issue 2026-01-15 Expiry 2029-01-15",
      diverFullName: "Hermes Demo",
      fallbackName: "single-hlo.png",
    });
    assert.equal(resolved.title, "HLO Helicopter Landing Officer");
    assert.doesNotMatch(resolved.title, /Academy|Hermes/);
  });

  it("keeps GWO Basic Safety Training instead of shortening it to GWO", () => {
    const page =
      "Example Wind Academy Hermes Demo has successfully completed GWO Basic Safety Training Date of issue 2026-01-15";
    const fromFullName = resolveCertificateTitle({
      name: "GWO Basic Safety Training",
      issuingBody: "Example Wind Academy",
      excerpt: page,
      diverFullName: "Hermes Demo",
    });
    assert.equal(fromFullName.title, "GWO Basic Safety Training");
    assert.equal(fromFullName.rejectedPersonName, false);

    const fromAcronym = resolveCertificateTitle({
      name: "GWO",
      issuingBody: "Example Wind Academy",
      excerpt: page,
      diverFullName: "Hermes Demo",
    });
    assert.equal(fromAcronym.title, "GWO Basic Safety Training");

    const fromHolder = resolveCertificateTitle({
      name: "Hermes Demo",
      issuingBody: "Example Wind Academy",
      excerpt: page,
      diverFullName: "Hermes Demo",
    });
    assert.equal(fromHolder.title, "GWO Basic Safety Training");
  });

  it("still rejects holder names, including accented names and a one-letter slip", () => {
    assert.equal(isPersonCertificateTitle("Hermes Demo", "Hermes Demo"), true);
    assert.equal(isPersonCertificateTitle("Håkan Gustafsson", HAKAN), true);
    assert.equal(isPersonCertificateTitle("Håkan Gustavsson", HAKAN), true);
    assert.equal(isPersonCertificateTitle("Gustavsson", HAKAN), true);
    assert.equal(isPersonCertificateTitle("Antonio Garcia", "Antonio Garcia"), true);
    assert.equal(isPersonCertificateTitle("BOSIET with CA-EBS", HAKAN), false);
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
