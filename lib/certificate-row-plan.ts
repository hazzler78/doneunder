import { certificationDocumentSourceRef } from "@/lib/certification-profile-utils";

/**
 * Row written before a certificate file is read, then updated with the real title.
 * A second read of the same file must fill this row instead of inserting another.
 */
export const CERTIFICATE_REVIEW_TITLE = "Certificate (needs title review)";

const ISSUER_PREFIX =
  /^(?:opito|imca|hse|twi|oeuk|oguk|adas|idsa|dnv|abs)\s+/;

const CERTIFICATE_SIGNAL =
  /\b(bosiet|foet|cswip|medical|medic|huet|ebs|gwo|stcw|h2s|diver|ndt|first aid|offshore|surface|bell|scuba|weld)/;

const FILE_EXTENSIONS = ["pdf", "png", "jpg", "jpeg"] as const;

export type CertificateIdentity = {
  name: string;
  cert_number?: string | null;
  issuing_body?: string | null;
  issue_date?: string | null;
  expiry_date?: string | null;
};

export type StoredCertificateRow = CertificateIdentity & {
  id?: string;
  source_ref?: string | null;
};

export function isPlaceholderCertificateTitle(name: string) {
  return name.trim().toLowerCase().startsWith(CERTIFICATE_REVIEW_TITLE.toLowerCase());
}

export function isDatelessPlaceholder(row: {
  name: string;
  cert_number?: string | null;
  issue_date?: string | null;
  expiry_date?: string | null;
}) {
  return (
    isPlaceholderCertificateTitle(row.name) &&
    !row.cert_number?.trim() &&
    !row.issue_date?.trim() &&
    !row.expiry_date?.trim()
  );
}

function normalizedTitle(value: string | null | undefined) {
  return (value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Title with one leading issuer token removed, so "OPITO BOSIET with CA-EBS" matches "BOSIET with CA-EBS". */
export function certificateTitleCore(name: string) {
  const normalized = normalizedTitle(name);
  return normalized.replace(ISSUER_PREFIX, "");
}

export function certificateTitleHasSignal(name: string) {
  if (!name.trim() || isPlaceholderCertificateTitle(name)) return false;
  return CERTIFICATE_SIGNAL.test(certificateTitleCore(name));
}

export function sameCertificateTitle(left: string, right: string) {
  const a = certificateTitleCore(left);
  const b = certificateTitleCore(right);
  return a.length >= 3 && a === b;
}

function normalizedNumber(value: string | null | undefined) {
  const normalized = (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  return normalized || null;
}

/** True/false when both numbers are present. Null when either side has no number. */
export function certificateNumbersAgree(left?: string | null, right?: string | null) {
  const a = normalizedNumber(left);
  const b = normalizedNumber(right);
  if (!a || !b) return null;
  return a === b;
}

function sameDay(left?: string | null, right?: string | null) {
  if (!left?.trim() || !right?.trim()) return false;
  return left.trim().slice(0, 10) === right.trim().slice(0, 10);
}

function datesConflict(left: CertificateIdentity, right: CertificateIdentity) {
  if (left.expiry_date && right.expiry_date && !sameDay(left.expiry_date, right.expiry_date)) return true;
  if (left.issue_date && right.issue_date && !sameDay(left.issue_date, right.issue_date)) return true;
  return false;
}

function datesAlign(left: CertificateIdentity, right: CertificateIdentity) {
  return sameDay(left.expiry_date, right.expiry_date) || sameDay(left.issue_date, right.issue_date);
}

/** Same ticket, including an issuer prefix the model added and a second read that missed the date. */
export function readsRepresentSameCertificate(left: CertificateIdentity, right: CertificateIdentity) {
  const numbers = certificateNumbersAgree(left.cert_number, right.cert_number);
  if (numbers === false) return false;
  if (numbers === true) return !datesConflict(left, right);
  if (!left.name.trim() || !right.name.trim()) return false;
  if (!sameCertificateTitle(left.name, right.name)) return false;
  return !datesConflict(left, right);
}

function readRichness(read: CertificateIdentity) {
  return (
    (read.expiry_date?.trim() ? 4 : 0) +
    (read.issue_date?.trim() ? 2 : 0) +
    (read.cert_number?.trim() ? 1 : 0)
  );
}

/** Keep the dated read, and the title that is not just an issuer glued on the front. */
export function preferredCertificateTitle(stored: string, incoming: string) {
  const current = stored.trim();
  const next = incoming.trim();
  if (!current || isPlaceholderCertificateTitle(current)) return next || current;
  if (!next) return current;
  if (sameCertificateTitle(current, next)) {
    const currentNorm = normalizedTitle(current);
    const nextNorm = normalizedTitle(next);
    const core = certificateTitleCore(current);
    if (nextNorm === core && currentNorm !== core) return next;
    if (currentNorm === core && nextNorm !== core) return current;
    return nextNorm.length >= currentNorm.length ? next : current;
  }
  if (certificateTitleHasSignal(current) && !certificateTitleHasSignal(next)) return current;
  if (certificateTitleHasSignal(next) && !certificateTitleHasSignal(current)) return next;
  return next;
}

export function collapseCertificateReads<T extends CertificateIdentity>(reads: T[]): T[] {
  const out: T[] = [];
  for (const read of reads) {
    const index = out.findIndex((item) => readsRepresentSameCertificate(item, read));
    if (index < 0) {
      out.push(read);
      continue;
    }
    const previous = out[index];
    const richer = readRichness(read) > readRichness(previous) ? read : previous;
    const other = richer === read ? previous : read;
    out[index] = {
      ...richer,
      name: preferredCertificateTitle(other.name, richer.name),
      cert_number: richer.cert_number?.trim() ? richer.cert_number : other.cert_number,
      issuing_body: richer.issuing_body?.trim() ? richer.issuing_body : other.issuing_body,
      issue_date: richer.issue_date?.trim() ? richer.issue_date : other.issue_date,
      expiry_date: richer.expiry_date?.trim() ? richer.expiry_date : other.expiry_date,
    };
  }
  return out;
}

/**
 * Source refs for one stored file and the photo/PDF pair that used to be written for it.
 * Includes the raw path and the `file:` form. A CV import stores the raw path.
 */
export function certificateFileSourceRefs(storagePath: string) {
  const refs = new Set<string>();
  const add = (path: string) => {
    const trimmed = path.trim();
    if (!trimmed) return;
    refs.add(trimmed);
    if (!trimmed.startsWith("file:") && !trimmed.startsWith("source:")) {
      refs.add(certificationDocumentSourceRef(trimmed));
    }
  };
  add(storagePath);
  const match = storagePath.trim().match(/^(.*)\.([a-z0-9]+)$/i);
  if (!match) return [...refs];
  const stem = match[1];
  for (const ext of FILE_EXTENSIONS) add(`${stem}.${ext}`);
  return [...refs];
}

export function certificateMatchSourceRefs(storagePath: string | undefined, extra?: string[]) {
  const refs = new Set<string>();
  if (storagePath) {
    for (const ref of certificateFileSourceRefs(storagePath)) refs.add(ref);
  }
  for (const extraRef of extra ?? []) {
    for (const ref of certificateFileSourceRefs(extraRef)) refs.add(ref);
  }
  return refs;
}

/**
 * Pick the row a read should update. File-scoped: a chat row for an older BOSIET is not a match.
 * One certificate in the file updates the placeholder, or the only row, instead of inserting.
 */
export function chooseStoredRowForCertificateRead<T extends StoredCertificateRow>(input: {
  fileRows: T[];
  read: CertificateIdentity;
  singleTicket: boolean;
}): T | null {
  const { fileRows, read, singleTicket } = input;
  if (fileRows.length === 0 || !read.name.trim()) return null;

  const numberHits = fileRows.filter(
    (row) => certificateNumbersAgree(row.cert_number, read.cert_number) === true,
  );
  if (numberHits.length === 1) return numberHits[0];
  if (numberHits.length > 1) {
    return numberHits.find((row) => datesAlign(row, read)) ?? (singleTicket ? numberHits[0] : null);
  }

  const titleHits = fileRows.filter((row) => sameCertificateTitle(row.name, read.name));
  if (titleHits.length === 1) return titleHits[0];
  if (titleHits.length > 1) {
    return titleHits.find((row) => datesAlign(row, read)) ?? (singleTicket ? titleHits[0] : null);
  }

  const placeholders = fileRows.filter((row) => isDatelessPlaceholder(row));
  if (placeholders.length >= 1) return placeholders[0];

  if (singleTicket && fileRows.length === 1) {
    const only = fileRows[0];
    if (certificateNumbersAgree(only.cert_number, read.cert_number) === false) return null;
    return only;
  }
  return null;
}

/**
 * One ticket, or one real ticket plus a weak alias (an issuer line or a review label).
 * Two titles the matcher does not recognise stay separate.
 */
export function fileReadIsSingleTicket(reads: CertificateIdentity[]) {
  const collapsed = collapseCertificateReads(reads.filter((read) => read.name.trim()));
  if (collapsed.length <= 1) return true;
  const strong = collapsed.filter((read) => certificateTitleHasSignal(read.name));
  const weak = collapsed.length - strong.length;
  return strong.length === 1 && weak >= 1;
}
