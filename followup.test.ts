import { expect, test } from "bun:test";
import { meaningful, suggestions } from "./followup.ts";

test("continuations keep the previous task even when the catalog echoes the chatter", () => {
  const skills = [
    { name: "continue", description: "go on and fix it" },
    { name: "check-project", description: "давай проверь ещё раз" },
    { name: "build-app", description: "review code and run tests" },
  ];
  for (const query of [
    "", "...", "дальше", "давай", "ещё", "продолжи", "ок", "почини", "сделай", "Проверь ещё!",
    "Давай, продолжай", "проверь проект ещё раз", "OK", "yes", "continue", "go on", "fix it",
    "please review the code and run tests", "build a new app",
  ]) {
    expect(meaningful(query)).toBe(false);
    expect(suggestions(skills, query)).toEqual([]);
  }
});

test("a topic switch needs no project hint, and a single title clue must be distinctive", () => {
  const skills = [
    { name: "swiftui-layout", description: "Views" },
    { name: "docker-compose", description: "Containers" },
    { name: "docker-images", description: "Containers" },
    { name: "container-registry", description: "Docker Compose registry" },
  ];
  expect(meaningful("проверь SwiftUI")).toBe(true);
  expect(suggestions(skills, "проверь SwiftUI")).toEqual(["swiftui-layout"]);
  expect(meaningful("Now use Docker Compose")).toBe(true);
  expect(suggestions(skills, "Now use Docker Compose")).toEqual(["docker-compose", "container-registry"]);
  expect(suggestions(skills, "docker docker DOCKER")).toEqual([]);
  expect(suggestions(skills, "composers")).toEqual([]);
});

test("summary evidence needs independent clues, not repetition or catalog-wide boilerplate", () => {
  const skills = [
    { name: "navigation", description: "Mobile development: загрузка карты района" },
    { name: "payments", description: "Mobile development: банковские карты" },
    { name: "profiles", description: "Mobile development: профиль" },
  ];
  expect(suggestions(skills, "Проверь загрузку карты")).toEqual(["navigation"]);
  expect(suggestions(skills, "загрузка загрузку")).toEqual([]);
  expect(suggestions(skills, "mobile development")).toEqual([]);
});

test("exact references respect namespaces and never expose hidden skills or fallback siblings", () => {
  const skills = [
    { name: "ops:restore", description: "" },
    { name: "ops:backup", description: "", hide: true },
    { name: "backup", description: "" },
    { name: "check", description: "" },
    { name: "check-project", description: "" },
  ];
  expect(meaningful("skill://check")).toBe(true);
  expect(suggestions(skills, "skill://check")).toEqual(["check"]);
  expect(suggestions(skills, "Use `check-project`")).toEqual(["check-project"]);
  expect(suggestions(skills, "OPS:RESTORE")).toEqual(["ops:restore"]);
  expect(suggestions(skills, "Use `skill://OPS:restore`.")).toEqual(["ops:restore"]);
  expect(suggestions(skills, "skill://ops:backup")).toEqual([]);
  expect(suggestions(skills, "ops:missing")).toEqual([]);
  expect(suggestions(skills, "backup")).toEqual(["backup"]);
});

test("exact names lead, duplicate rows cannot crowd out ties, and only three hints survive", () => {
  const skills = ["docker-compose-z", "docker-compose-b", "docker-compose-a", "docker-compose-a", "docker-compose-c"]
    .map(name => ({ name, description: "" }));
  const expected = ["docker-compose-z", "docker-compose-a", "docker-compose-b"];
  expect(suggestions(skills, "docker-compose-z")).toEqual(expected);
  expect(suggestions(skills.toReversed(), "docker-compose-z")).toEqual(expected);
});
