import { expect, test } from "bun:test";
import { search, shortlist, type Skill } from "../src/rank.ts";

test("pins follow caller order, are exact, and never override an explicitly hidden skill", () => {
  const skills = [
    { name: "bundle", description: "" },
    { name: "bundle-extra", description: "" },
    { name: "private", description: "", hide: true, source: "plugin:project" },
    { name: "zoning", description: "" },
    { name: "handbook", description: "", source: "file:project" },
  ];
  const pins = ["private", "missing", "zoning", "bundle", "bundle"];
  expect(shortlist(skills, "", "private", 10, pins)).toEqual(["zoning", "bundle", "handbook"]);
  expect(shortlist(skills, "", "", 1, pins)).toEqual(["zoning"]);
});

test("scope, task and repository signals survive a tight limit ahead of stack-only entries", () => {
  const skills = [
    { name: "a-typescript", description: "" },
    { name: "routing", description: "Typescript" },
    { name: "orchard-routing", description: "" },
    { name: "local", description: "", source: "plugin:project" },
    { name: "orchard", description: "" },
  ];
  expect(shortlist(skills, "orchard typescript", "routing bug", 4, [])).toEqual([
    "local", "orchard-routing", "routing", "orchard",
  ]);
});

test("ties do not depend on discovery order, and duplicates cannot consume a second slot", () => {
  const skills = [
    { name: "zinc", description: "copper" },
    { name: "brass", description: "copper" },
    { name: "brass", description: "copper copper" },
  ];
  expect(shortlist(skills, "", "copper", 2, [])).toEqual(["brass", "zinc"]);
  expect(shortlist(skills.toReversed(), "", "copper", 2, [])).toEqual(["brass", "zinc"]);
  expect(shortlist(skills, "", "", 2, [])).toEqual([]);
});

test("an explicit qualified lookup finds hidden skills without returning namespace siblings", () => {
  const hidden = { name: "infra:backup", description: "", hide: true };
  const skills = [
    { name: "infra:restore", description: "restore a backup" },
    { name: "backup", description: "" },
    hidden,
  ];
  expect(search(skills, "infra:backup", 5)).toEqual([hidden]);
  expect(search(skills, " skill://INFRA:backup ", 5)).toEqual([hidden]);
  expect(search(skills, "infra:missing", 5)).toEqual([]);
  expect(search(skills, "backup", 1)).toEqual([skills[1]]);
});

test("natural queries match words and inflections, not substrings or boilerplate", () => {
  const skills: Skill[] = [
    { name: "notices", description: "Use this skill for Google alerts" },
    { name: "go-tools", description: "Build checks" },
    { name: "city", description: "Come aggiornare la mappa del quartiere" },
  ];
  expect(search(skills, "How do I use Go?", 5)).toEqual([skills[1]]);
  expect(search(skills, "Come aggiornare le mappe?", 5)).toEqual([skills[2]]);
  expect(search(skills, "Mostra la mappa", 5)).toEqual([skills[2]]);
  expect(search(skills, "unrelated", 5)).toEqual([]);
  expect(search(skills, "   ", 5)).toEqual([]);
  expect(search(skills, "city", -1)).toEqual([]);
  expect(shortlist(skills, "", "", 0, ["city"])).toEqual([]);
});

test("short identifiers stay distinct in mixed-script queries and project hints", () => {
  const skills = [
    { name: "compiler", description: "Go" },
    { name: "search-engine", description: "Google" },
    { name: "managed", description: "C#" },
    { name: "native", description: "C++" },
  ];
  expect(search(skills, "部署Go服务", 5)).toEqual([skills[0]]);
  expect(search(skills, "تصحيح C#", 5)).toEqual([skills[2]]);
  expect(shortlist(skills, "c++", "", 5, [])).toEqual(["native"]);
  expect(search(skills, "go", 5)).toEqual([skills[0]]);
});

test("a changed final letter in prose counts less than an exact word, not a title or version", () => {
  const skills = [
    { name: "area", description: "libra" },
    { name: "region", description: "libri" },
    { name: "libro-export", description: "tool12 SwiftUI" },
  ];
  expect(search(skills, "libro", 5)).toEqual([skills[2], skills[0], skills[1]]);
  expect(search(skills, "libri", 5)).toEqual([skills[1], skills[0]]);
  expect(search(skills, "tool13 Swift", 5)).toEqual([]);
});

test('recent reads break ties only among relevant candidates, not inactive or unrelated skills', () => {
  const skills = ['alpha', 'beta', 'gamma', 'delta'].map(name =>
    ({ name, description: name === 'delta' ? 'Other' : 'Compression' }));
  const usage = new Map([
    ['alpha', { count: 100, state: 'archive' }],
    ['beta', { count: 3, state: 'active' }],
    ['delta', { count: 2000, state: 'active' }],
  ]);
  expect(shortlist(skills, '', 'compression', 4, [], { usage })).toEqual(['beta', 'alpha', 'gamma']);
  expect(shortlist(skills, '', 'compression', 2, [], { usage, duplicates: [['alpha', 'beta']] })).toEqual(['beta', 'gamma']);
  expect(shortlist(skills, '', '', 2, ['beta', 'alpha'], { duplicates: [['alpha', 'beta']] })).toEqual(['beta', 'alpha']);
});

test('similarity needs separation and cannot hijack a qualified search', () => {
  const skills = ['alpha', 'beta', 'gamma'].map(name => ({ name, description: '' }));
  const semantic = new Map(skills.map(skill => [skill.name, 0.84]));
  expect(search(skills, 'unrelated', 5, { semantic })).toEqual([]);
  semantic.set('gamma', 0.94);
  expect(search(skills, 'unrelated', 5, { semantic })).toEqual([skills[2]]);
  expect(search(skills, 'skill://alpha', 5, { semantic })).toEqual([skills[0]]);
});
