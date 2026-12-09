"use strict";
/* global module, window */

// Security-scan helpers shared by the renderer and tests. No frames or identities are stored here.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PixiSecurity = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const MIN_KNOWN_SCORE = 0.55;

  function knownName(item) {
    if (!item || typeof item.name !== "string") return "";
    const name = item.name.trim();
    if (!name || name.toLowerCase() === "stranger") return "";
    if (item.score != null) {
      const score = Number(item.score);
      if (Number.isFinite(score) && score < MIN_KNOWN_SCORE) return "";
    }
    return name;
  }

  function viewUnknownCount(p) {
    const people = Array.isArray(p && p.people) ? p.people : [];
    const reportedFaces = Math.max(0, Number((p && p.faces) || 0));
    if (people.length) {
      let unknown = people.filter((x) => !knownName(x)).length;
      // A detector can know there were faces but not return per-face entries.
      if (reportedFaces > people.length) unknown += reportedFaces - people.length;
      return unknown;
    }
    if (p && knownName(p)) return Math.max(0, reportedFaces - 1);
    if (p && p.name === "stranger") return Math.max(1, reportedFaces);
    if (p && p.name && reportedFaces) return reportedFaces; // low-confidence or otherwise unrecognized face
    if (reportedFaces > 0 && !p.name) return reportedFaces;
    return 0;
  }

  function mergeRoomScans(scans) {
    const known = new Map();
    let unknownCount = 0;

    for (const scan of Array.isArray(scans) ? scans : []) {
      if (!scan) continue;
      const people = Array.isArray(scan.people) ? scan.people : [];
      const sources = people.length ? people : [scan];
      for (const person of sources) {
        const name = knownName(person);
        if (!name) continue;
        const score = Number(person.score) || 0;
        const previous = known.get(name);
        if (!previous || score > previous.score) known.set(name, { name, score });
      }
      // The same stranger can appear in adjacent views. We cannot prove duplicates
      // without face embeddings, so retain the largest per-view unknown count.
      unknownCount = Math.max(unknownCount, viewUnknownCount(scan));
    }

    const recognized = [...known.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const unknownPeople = Array.from({ length: unknownCount }, () => ({ name: "stranger", score: 0 }));
    return {
      name: recognized.length ? recognized[0].name : unknownCount ? "stranger" : null,
      score: recognized.length ? recognized[0].score : 0,
      people: [...recognized, ...unknownPeople],
      faces: recognized.length + unknownCount,
      unknownCount,
    };
  }

  function securityReport(p = {}) {
    const recognized = [];
    const seen = new Set();
    const source = Array.isArray(p.people) && p.people.length ? p.people : [p];
    for (const person of source) {
      const name = knownName(person);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      recognized.push(name);
    }
    if (!recognized.length && p.name) {
      const name = knownName(p);
      if (name) recognized.push(name);
    }

    const actualUnknown = Number.isFinite(Number(p.unknownCount)) && p.unknownCount != null
      ? Math.max(0, Number(p.unknownCount))
      : viewUnknownCount(p);
    const parts = recognized.sort((a, b) => a.localeCompare(b)).map((name) => `${name} recognized`);
    if (actualUnknown === 1) parts.push("1 unknown person");
    else if (actualUnknown > 1) parts.push(`${actualUnknown} unknown people`);

    const faces = recognized.length + actualUnknown;
    if (faces === 0 && recognized.length === 0 && actualUnknown === 0) {
      return { line: "Security scan: no one in view.", signature: "empty", unknown: false };
    }
    if (!parts.length) parts.push("1 unknown person");
    const list = parts.join(", ");
    const prefix = actualUnknown ? "Security alert" : "Security scan";
    let suffix = "";
    if (actualUnknown === 1) suffix = " Please identify the unknown person.";
    else if (actualUnknown > 1) suffix = " Please identify yourselves.";
    return {
      line: `${prefix}: ${list}.${suffix}`,
      signature: JSON.stringify({ known: recognized.sort(), unknown: actualUnknown, empty: false }),
      unknown: Boolean(actualUnknown),
    };
  }

  const OFFICIAL_OPENINGS = [
    "Quack. Official notice: security mode activated; I shall call {agency}.",
    "Quack. Attention, please. Full inspection underway; I am going to call {agency}.",
    "Quack. Pursuant to security protocol, I shall call {agency}.",
    "Quack. Official inspection order: I will call {agency}.",
    "Quack. Security procedure initiated; I shall contact {agency}.",
    "Quack. Please remain in place; I am calling {agency}.",
    "Quack. This inspection is official. I shall call {agency}.",
    "Quack. Notice of security activation: {agency} will be called.",
    "Quack. I am displeased. Full inspection underway; I shall call {agency}.",
    "Quack. I object. Official inspection order: I will call {agency}.",
  ];
  const AGENCY_ADJECTIVES = [
    "National", "Federal", "Municipal", "Sovereign", "Central", "Regional", "Emergency", "Interdepartmental",
    "Quack", "Feather", "Feathered", "Webbed", "Duckling", "Mallard", "Canard", "Aquatic", "Rubber", "Preening",
    "Global", "Secret", "Royal", "Golden", "Green", "Orange", "Pond", "Breadcrumb", "Waterfowl", "Avian",
  ];
  const AGENCY_NOUNS = [
    "Duck", "Duckling", "Mallard", "Canard", "Quack", "Feather", "Feather", "Wing", "Beak", "Pond", "Preening",
    "Waterfowl", "Avian", "Breadcrumb", "Webbed Foot", "Waddle", "Feathered", "Inspection", "Security", "Safety",
    "Compliance", "Protocol", "Incident", "Emergency", "Room", "Duck", "Bureau", "Regulatory", "Plumage",
  ];
  const AGENCY_FORMS = [
    "Agency", "Bureau", "Department", "Office", "Commission", "Directorate", "Authority", "Division", "Unit",
    "Task Force", "Council", "Corporation", "Coalition", "Committee", "Institute",
  ];

  let lastAgency = "";
  let lastOpening = "";

  function pick(list, random) {
    return list[Math.floor(random() * list.length) % list.length];
  }

  function securityOpeningLine(random = Math.random) {
    let agency = lastAgency;
    let attempts = 0;
    while (attempts++ < 8 && agency === lastAgency) {
      const article = pick(["The", "The", "A", "A", "Our"], random);
      agency = `${article} ${pick(AGENCY_ADJECTIVES, random)} ${pick(AGENCY_NOUNS, random)} ${pick(AGENCY_FORMS, random)}`;
    }
    if (agency === lastAgency) agency += " of Final Review";
    let template = pick(OFFICIAL_OPENINGS, random);
    let line = template.replace("{agency}", agency);
    if (line === lastOpening) {
      template = OFFICIAL_OPENINGS[(OFFICIAL_OPENINGS.indexOf(template) + 1) % OFFICIAL_OPENINGS.length];
      line = template.replace("{agency}", agency);
    }
    lastAgency = agency;
    lastOpening = line;
    return line;
  }

  function roomPanStops(originalPan = 0, limit = 150, step = 30) {
    const stops = [];
    const start = -Math.abs(limit);
    const end = Math.abs(limit);
    for (let pan = start; pan <= end; pan += step) stops.push(pan);
    if (stops[stops.length - 1] !== end) stops.push(end);
    if (Number.isFinite(Number(originalPan))) stops.push(Math.max(start, Math.min(end, Number(originalPan))));
    return [...new Set(stops.map((n) => Math.round(n)))].sort((a, b) => a - b);
  }

  return { MIN_KNOWN_SCORE, knownName, viewUnknownCount, mergeRoomScans, securityReport, securityOpeningLine, roomPanStops };
});
