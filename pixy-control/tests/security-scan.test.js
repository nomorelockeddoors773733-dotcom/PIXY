"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const SecurityScan = require("../src/security-scan");

test("full-room scans merge recognized people and retain unknowns", () => {
  const merged = SecurityScan.mergeRoomScans([
    { name: "Brian", score: 0.71, faces: 1, people: [{ name: "Brian", score: 0.71 }] },
    { name: "Omer", score: 0.82, faces: 1, people: [{ name: "Omer", score: 0.82 }] },
    { name: "stranger", score: 0, faces: 1, people: [{ name: "stranger", score: 0 }] },
    { name: "Brian", score: 0.9, faces: 1, people: [{ name: "Brian", score: 0.9 }] },
  ]);
  assert.deepEqual(merged.people.filter((p) => p.name !== "stranger").map((p) => p.name).sort(), ["Brian", "Omer"]);
  assert.equal(merged.unknownCount, 1);
  assert.match(SecurityScan.securityReport(merged).line, /Brian recognized, Omer recognized, 1 unknown person/);
});

test("low-confidence Brian matches are not promoted to a recognized identity", () => {
  const merged = SecurityScan.mergeRoomScans([
    { name: "Brian", score: 0.45, faces: 1, people: [{ name: "Brian", score: 0.45 }] },
  ]);
  assert.equal(merged.people.some((p) => p.name === "Brian"), false);
  assert.equal(merged.people.filter((p) => p.name === "stranger").length, 1);
  assert.doesNotMatch(SecurityScan.securityReport(merged).line, /Brian recognized/);
});

test("security mode opens with fresh official duck lines and invented agencies", () => {
  let seed = 0x12345678;
  const random = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const lines = Array.from({ length: 40 }, () => SecurityScan.securityOpeningLine(random));
  assert.equal(new Set(lines).size, lines.length);
  for (const line of lines) {
    assert.match(line, /^Quack\. /);
    assert.match(line, /call|calling|contact|called/i);
    assert.match(line, /Agency|Bureau|Department|Office|Commission|Directorate|Authority|Division|Unit|Task Force|Council|Corporation|Coalition|Committee|Institute/);
  }
});

test("room pan scan covers the full safe panorama", () => {
  const stops = SecurityScan.roomPanStops(0);
  assert.equal(stops[0], -150);
  assert.equal(stops[stops.length - 1], 150);
  assert.ok(stops.includes(0));
  assert.ok(stops.includes(-120));
  assert.ok(stops.includes(120));
  for (let i = 1; i < stops.length; i++) assert.ok(stops[i] > stops[i - 1]);
});
