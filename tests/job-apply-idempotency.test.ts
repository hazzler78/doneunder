import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JOB_CATALOG } from "../lib/job-catalog";
import {
  alreadyAppliedMessage,
  claimMaySend,
  companyNameFromJobTitle,
  competingClaimMessage,
  existingApplicationMessage,
  parseJobApplicationRow,
  reconcileApplyReply,
  toHermesMatchView,
  withJobApplyLock,
  type JobApplicationRecord,
  scoreDiverAgainstJob,
} from "../lib/jobs";

const nordsee = JOB_CATALOG.find((job) => job.id === "job-nordseetaucher-2026-11")!;

function row(partial: Partial<JobApplicationRecord> & Pick<JobApplicationRecord, "claimId" | "phase" | "appliedAt">): JobApplicationRecord {
  return {
    jobId: nordsee.id,
    company: "NORDSEETAUCHER",
    ok: false,
    ...partial,
  };
}

describe("apply idempotency", () => {
  it("names the company and the date of a previous application", () => {
    assert.equal(companyNameFromJobTitle(nordsee.title), "NORDSEETAUCHER");
    const baltic = JOB_CATALOG.find((job) => job.id === "job-baltic-taucher-2026-11");
    assert.equal(companyNameFromJobTitle(baltic!.title), "Baltic Taucher");
    assert.equal(
      alreadyAppliedMessage("NORDSEETAUCHER", "2026-11-18T15:04:00.000Z"),
      "You already applied to NORDSEETAUCHER on 18 November 2026.",
    );
  });

  it("treats a successful hermes_apply_job row as already applied and ignores claims", () => {
    const parsed = parseJobApplicationRow({
      input: JSON.stringify({
        jobId: nordsee.id,
        title: nordsee.title,
        to: "info@nordseetaucher.de",
      }),
      output: { ok: true, id: "email_1" },
      created_at: "2026-11-18T15:04:00.000Z",
    });
    assert.equal(parsed?.ok, true);
    assert.equal(parsed?.company, "NORDSEETAUCHER");
    assert.equal(parsed?.phase, "sent");
    const claim = parseJobApplicationRow({
      input: JSON.stringify({ jobId: nordsee.id, phase: "claim", claimId: "claim-1", title: nordsee.title }),
      output: { ok: false, phase: "claim" },
      created_at: "2026-11-18T15:05:00.000Z",
    });
    assert.equal(claim?.ok, false);
    assert.equal(claim?.phase, "claim");
    const message = existingApplicationMessage([claim!, parsed!], nordsee.id, "NORDSEETAUCHER");
    assert.equal(message, "You already applied to NORDSEETAUCHER on 18 November 2026.");
  });

  it("lets only the earliest fresh claim send", () => {
    const now = new Date("2026-11-18T12:00:05.000Z");
    const rows = [
      row({ claimId: "b", phase: "claim", appliedAt: "2026-11-18T12:00:01.000Z" }),
      row({ claimId: "a", phase: "claim", appliedAt: "2026-11-18T12:00:00.000Z" }),
    ];
    assert.equal(claimMaySend(rows, nordsee.id, "a", now), true);
    assert.equal(claimMaySend(rows, nordsee.id, "b", now), false);
    assert.match(competingClaimMessage(rows, nordsee.id, "b", "NORDSEETAUCHER", now), /18 November 2026/);
  });

  it("does not let a failed claim block a later retry", () => {
    const now = new Date("2026-11-18T12:05:00.000Z");
    const rows = [
      row({ claimId: "a", phase: "claim", appliedAt: "2026-11-18T12:00:00.000Z" }),
      row({ claimId: "a", phase: "failed", appliedAt: "2026-11-18T12:01:00.000Z" }),
      row({ claimId: "b", phase: "claim", appliedAt: "2026-11-18T12:04:00.000Z" }),
    ];
    assert.equal(claimMaySend(rows, nordsee.id, "b", now), true);
  });

  it("ignores a claim older than the in-flight window", () => {
    const now = new Date("2026-11-18T12:30:00.000Z");
    const rows = [row({ claimId: "stale", phase: "claim", appliedAt: "2026-11-18T12:00:00.000Z" })];
    assert.equal(claimMaySend(rows, nordsee.id, "fresh", now), true);
  });

  it("serializes apply attempts for the same diver and job", async () => {
    let current = 0;
    let max = 0;
    const run = () =>
      withJobApplyLock("diver:job-nordseetaucher-2026-11", async () => {
        current += 1;
        max = Math.max(max, current);
        await new Promise((resolve) => setTimeout(resolve, 20));
        current -= 1;
      });
    await Promise.all([run(), run(), run()]);
    assert.equal(max, 1);
  });
});

describe("Hermes apply copy", () => {
  it("replaces a strong-fit confirmation when apply would reject", () => {
    const match = scoreDiverAgainstJob(
      nordsee,
      {
        certs: [
          { name: "Geprüfter Taucher (IHK)" },
          { name: "Medical buceo", expiryDate: "2027-01-01", issuingBody: "Hospital Universitario" },
        ],
      },
      new Date("2026-11-19T12:00:00.000Z"),
    );
    const view = toHermesMatchView(match, nordsee);
    assert.equal(view.canApply, false);
    const reply = reconcileApplyReply("Strong fit (score 100). Confirm you want to apply.", {
      blockedMessage: view.sayToDiver,
    });
    assert.equal(reply, view.sayToDiver);
    assert.match(reply, /Upload a current G31/);
    assert.doesNotMatch(reply, /score 100|strong fit/i);
  });

  it("keeps a real send, and replaces a second 'application sent' with the dated message", () => {
    const dated = "You already applied to NORDSEETAUCHER on 18 November 2026.";
    assert.equal(
      reconcileApplyReply("Application sent to NORDSEETAUCHER.", {
        sent: true,
        alreadyAppliedMessage: dated,
      }),
      "Application sent to NORDSEETAUCHER.",
    );
    assert.equal(
      reconcileApplyReply("Application sent to NORDSEETAUCHER.", {
        alreadyAppliedMessage: dated,
      }),
      dated,
    );
  });

  it("offers apply only when canApply is true", () => {
    const match = scoreDiverAgainstJob(
      nordsee,
      {
        certs: [
          { name: "Surface Supplied (Top Up)", issuingBody: "HSE" },
          { name: "G31 Tauchtauglichkeit", expiryDate: "2027-06-01" },
        ],
      },
      new Date("2026-11-19T12:00:00.000Z"),
    );
    const view = toHermesMatchView(match, nordsee);
    assert.equal(view.canApply, true);
    assert.equal(view.strongFit, true);
    assert.equal(view.askForConfirmation, true);
    assert.equal(typeof view.score, "number");
    assert.notEqual(view.score, 100);
  });
});
