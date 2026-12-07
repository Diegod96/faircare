export type CmsHptEntry = {
  locationNames: string[];
  mrfUrl: string;
  sourcePageUrl: string | null;
  contactName: string | null;
  contactEmail: string | null;
};

export type CmsHptParseResult = {
  entries: CmsHptEntry[];
  rawStanzaCount: number;
  warnings: string[];
};

type Stanza = {
  locationNames: string[];
  mrfUrl: string | null;
  sourcePageUrl: string | null;
  contactName: string | null;
  contactEmail: string | null;
  line: number;
};

const KNOWN_KEYS = new Set([
  "location-name",
  "source-page-url",
  "mrf-url",
  "contact-name",
  "contact-email",
]);

const HTML_MARKERS = ["<!doctype html", "<html", "_incapsula_resource", "incapsula", "<script"];

function newStanza(line: number): Stanza {
  return {
    locationNames: [],
    mrfUrl: null,
    sourcePageUrl: null,
    contactName: null,
    contactEmail: null,
    line,
  };
}

function isEmptyStanza(s: Stanza): boolean {
  return (
    s.locationNames.length === 0 &&
    s.mrfUrl === null &&
    s.sourcePageUrl === null &&
    s.contactName === null &&
    s.contactEmail === null
  );
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Parses a hospital's cms-hpt.txt discovery file (45 CFR 180.50(d)(6)) into one entry per
 * distinct mrf-url. Throws on HTML/anti-bot responses and when no valid mrf-url remains.
 */
export function parseCmsHptTxt(rawText: string, sourceUrl?: string): CmsHptParseResult {
  const where = sourceUrl ?? "cms-hpt.txt";
  const text = rawText.replace(/^﻿/, "");
  const lowered = text.toLowerCase();
  const marker = HTML_MARKERS.find((m) => lowered.includes(m));
  if (marker) {
    throw new Error(
      `${where} returned an HTML page (matched "${marker}"; likely an anti-bot challenge or error page), not a cms-hpt.txt file`,
    );
  }

  const warnings: string[] = [];
  const stanzas: Stanza[] = [];
  const unknownKeys = new Set<string>();
  let current = newStanza(1);

  const flush = (nextLine: number) => {
    if (!isEmptyStanza(current)) stanzas.push(current);
    current = newStanza(nextLine);
  };

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = (lines[i] ?? "").trim();
    if (line === "") {
      flush(lineNo + 1);
      continue;
    }
    const match = /^([A-Za-z][A-Za-z_-]*)\s*:\s*(.*)$/.exec(line);
    if (!match) {
      warnings.push(`line ${lineNo}: ignored line without a "key: value" pair`);
      continue;
    }
    const key = (match[1] ?? "").toLowerCase().replace(/_/g, "-");
    const value = (match[2] ?? "").trim();
    if (!KNOWN_KEYS.has(key)) {
      if (!unknownKeys.has(key)) warnings.push(`line ${lineNo}: ignored unknown key "${key}"`);
      unknownKeys.add(key);
      continue;
    }
    if (value === "") continue;

    switch (key) {
      case "location-name":
        // A location-name after this stanza's mrf-url starts a new stanza even with no blank line.
        if (current.mrfUrl !== null) flush(lineNo);
        if (!current.locationNames.includes(value)) current.locationNames.push(value);
        break;
      case "mrf-url":
        if (current.mrfUrl !== null) {
          flush(lineNo);
          warnings.push(`line ${lineNo}: second mrf-url without a blank line started a new stanza`);
        }
        current.mrfUrl = value;
        break;
      case "source-page-url":
        current.sourcePageUrl ??= value;
        break;
      case "contact-name":
        current.contactName ??= value;
        break;
      case "contact-email":
        current.contactEmail ??= value;
        break;
    }
  }
  flush(lines.length + 1);

  const byUrl = new Map<string, CmsHptEntry>();
  for (const stanza of stanzas) {
    if (stanza.mrfUrl === null) {
      warnings.push(`stanza at line ${stanza.line}: skipped, no mrf-url`);
      continue;
    }
    if (!isHttpUrl(stanza.mrfUrl)) {
      warnings.push(`stanza at line ${stanza.line}: skipped invalid mrf-url "${stanza.mrfUrl}"`);
      continue;
    }
    const existing = byUrl.get(stanza.mrfUrl);
    if (!existing) {
      byUrl.set(stanza.mrfUrl, {
        locationNames: [...stanza.locationNames],
        mrfUrl: stanza.mrfUrl,
        sourcePageUrl: stanza.sourcePageUrl,
        contactName: stanza.contactName,
        contactEmail: stanza.contactEmail,
      });
      continue;
    }
    for (const name of stanza.locationNames) {
      if (!existing.locationNames.includes(name)) existing.locationNames.push(name);
    }
    existing.sourcePageUrl ??= stanza.sourcePageUrl;
    existing.contactName ??= stanza.contactName;
    existing.contactEmail ??= stanza.contactEmail;
  }

  if (byUrl.size === 0) {
    throw new Error(
      `${where} has no valid http(s) mrf-url entries (${stanzas.length} stanzas parsed${
        warnings.length > 0 ? `; ${warnings.slice(0, 3).join("; ")}` : ""
      })`,
    );
  }
  return { entries: [...byUrl.values()], rawStanzaCount: stanzas.length, warnings };
}
