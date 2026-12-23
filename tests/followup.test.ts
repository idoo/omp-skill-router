import { expect, test } from "bun:test";
import { suggestions } from "../src/followup.ts";

test("replies without topic evidence do not suggest skills in any language", () => {
  const skills = [
    { name: "database-recovery", description: "Continue a recovery after a failed migration" },
    { name: "swiftui-layout", description: "Reconcile a SwiftUI view hierarchy" },
    { name: "image-resize", description: "Resize project thumbnails" },
    { name: "go-modules", description: "Go modules on disk" },
  ];
  for (const query of [
    "", "...", "avanti", "dai", "ancora", "continua", "va bene", "correggi", "fallo", "Controlla ancora!",
    "Dai, continua", "ricontrolla il progetto", "OK", "yes", "continue", "go on", "fix it",
    "please review the code and run tests", "build a new app", "fortsätt", "weiter", "続けて", "sigue",
  ]) {
    expect(suggestions(skills, query)).toEqual([]);
  }
});

test("short identifiers in a request remain distinct from short connective words", () => {
  const skills = [{ name: "go-modules", description: "Go modules on disk" }];
  expect(suggestions(skills, "go on")).toEqual([]);
  expect(suggestions(skills, "Build with Go")).toEqual(["go-modules"]);
  expect(suggestions(skills, "go-modules")).toEqual(["go-modules"]);
});

test("a topic switch needs no project hint, and a single title clue must be distinctive", () => {
  const skills = [
    { name: "swiftui-layout", description: "Views" },
    { name: "docker-compose", description: "Containers" },
    { name: "docker-images", description: "Containers" },
    { name: "container-registry", description: "Docker Compose registry" },
  ];
  expect(suggestions(skills, "controlla SwiftUI")).toEqual(["swiftui-layout"]);
  expect(suggestions(skills, "Now use Docker Compose")).toEqual(["docker-compose", "container-registry"]);
  expect(suggestions(skills, "docker docker DOCKER")).toEqual([]);
  expect(suggestions(skills, "composers")).toEqual([]);
});

test("summary evidence needs independent clues, not repetition or catalog-wide boilerplate", () => {
  const skills = [
    { name: "navigation", description: "Mobile development: caricamento delle carte stradali" },
    { name: "payments", description: "Mobile development: carte bancarie" },
    { name: "profiles", description: "Mobile development: profilo" },
  ];
  expect(suggestions(skills, "Verifica i caricamenti di carte")).toEqual(["navigation"]);
  expect(suggestions(skills, "caricamento caricamenti")).toEqual([]);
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
