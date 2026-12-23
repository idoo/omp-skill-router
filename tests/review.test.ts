import { expect, test } from "bun:test";
import { review, ReviewHistory } from "../src/review.ts";

const signal = new AbortController().signal;
const variants = Array.from({ length: 13 }, (_, i) => ({
  name: `variant-${i}`, description: "Repair malformed book indexes",
}));
const two = variants.slice(0, 2);

async function withModel(
  respond: (request: Request) => Response | Promise<Response>,
  run: (url: string) => Promise<void>,
) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: respond });
  try { await run(server.url.origin); } finally { await server.stop(true); }
}

function answer(content: string) {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
}

test("reviews late, hidden and cross-source matches without exporting unrelated skills or file metadata", async () => {
  const others = Array.from({ length: 448 }, (_, i) => ({ name: `unrelated${i}`, description: `topic${i}` }));
  const description = `Rebuild a missing book index ${" ".repeat(12)}from headings. ${"detail ".repeat(40)}private-tail`;
  const skills = [...others,
    { name: "restore-index", description, hide: true, source: "private-source", filePath: "private-file" },
    { name: "rebuild-outline", description, body: "private-body" },
  ];
  const calls: { url: string; headers: Headers; body: string }[] = [];
  await withModel(async req => {
    calls.push({ url: req.url, headers: req.headers, body: await req.text() });
    return answer('{"duplicates":[1]}');
  }, async url => {
    expect(await review(skills, `${url}/v1/`, "fixture", signal)).toEqual({
      pairs: [["restore-index", "rebuild-outline"]], compared: 1,
    });
  });
  expect(calls).toHaveLength(1);
  expect(new URL(calls[0].url).pathname).toBe("/v1/chat/completions");
  expect(calls[0].headers.has("authorization")).toBe(false);
  const { body } = calls[0];
  expect(body).not.toMatch(/unrelated|private-/);
  const request = JSON.parse(body);
  expect(request.stream).toBe(false);
  expect(request.chat_template_kwargs.enable_thinking).toBe(false);
  const [{ a, b }] = JSON.parse(request.messages[1].content);
  expect(a.name).toBe("restore-index");
  expect(b.name).toBe("rebuild-outline");
  expect(a.description).toStartWith("Rebuild a missing book index from headings.");
  expect(a.description.length).toBeLessThanOrEqual(240);
});

test("shared boilerplate alone needs no server, while similar names can cross languages", async () => {
  let requests = 0;
  await withModel(() => {
    requests++;
    return answer('{"duplicates":[]}');
  }, async url => {
    const skills = [
      { name: "repair-book-index", description: "Use when validating chapters" },
      { name: "paint-wall", description: "Use when mixing pigments" },
    ];
    expect(await review(skills, url, "fixture", signal)).toEqual({ pairs: [], compared: 0 });
    expect(requests).toBe(0);
    skills.push({ name: "book-index-repair", description: "Vérifier la table des matières du livre" });
    expect(await review(skills, url, "fixture", signal)).toEqual({ pairs: [], compared: 1 });
  });
  expect(requests).toBe(1);
});

test("caps work on dense clusters and maps non-first batches back to their own names", async () => {
  const expected: [string, string][] = [];
  const sizes: number[] = [];
  await withModel(async req => {
    const request = JSON.parse(await req.text());
    const batch = JSON.parse(request.messages[1].content);
    sizes.push(batch.length);
    const { id, a, b } = batch.at(-1);
    expected.push([a.name, b.name]);
    return answer(JSON.stringify({ duplicates: [id] }));
  }, async url => {
    const result = await review(variants, url, "fixture", signal);
    expect(sizes).toEqual(Array(8).fill(8));
    expect(result).toEqual({ compared: 64, pairs: expected });
  });
});

test("an ID from a previous batch rejects the whole review", async () => {
  await withModel(() => answer('{"duplicates":[1]}'), async url => {
    await expect(review(variants, url, "fixture", signal)).rejects.toThrow("Invalid duplicate review response");
  });
});

test("rejects malformed, ambiguous or out-of-range model output without quoting it", async () => {
  const invalid = ["private-reply", "null", "[]", '{"duplicates":[],"other":true}',
    ...['"1"', "true", "1.5", "0", "2", "1,1"].map(ids => `{"duplicates":[${ids}]}`)];
  await withModel(() => invalid.length ? answer(invalid.shift()!) : new Response("private-reply"), async url => {
    const count = invalid.length + 1;
    for (let i = 0; i < count; i++) {
      await expect(review(two, url, "fixture", signal)).rejects.toThrow(/^Invalid duplicate review response$/);
    }
  });
});

test("rejects nonlocal, misleading, or credentialed URLs even for an empty catalog", async () => {
  for (const url of ["ftp://localhost", "http://localhost.example", "http://host.local.example", "http://192.0.2.1",
    "https://[2001:db8::1]", "http://127.0.0.1.example", "http://user@localhost", "http://localhost/?secret=1"]) {
    await expect(review([], url, "fixture", signal)).rejects.toThrow("local HTTP(S)");
  }
  for (const url of ["http://localhost", "https://[::1]", "https://service.local"]) {
    expect(await review([], url, "fixture", signal)).toEqual({ pairs: [], compared: 0 });
  }
});

test("does not follow redirects, retry server failures or start cancelled reviews", async () => {
  let calls = 0;
  await withModel(() => ++calls === 1
    ? new Response(null, { status: 307, headers: { Location: "/other" } })
    : new Response("private-error", { status: 503 }), async url => {
    await expect(review(two, url, "fixture", AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
    expect(calls).toBe(0);
    await expect(review(two, url, "fixture", signal)).rejects.toThrow();
    expect(calls).toBe(1);
    await expect(review(two, url, "fixture", signal)).rejects.toThrow(/^Duplicate review failed \(HTTP 503\)$/);
    expect(calls).toBe(2);
  });
});

test("a busy llama.cpp slot never receives a completion", async () => {
  const paths: string[] = [];
  await withModel(req => {
    paths.push(new URL(req.url).pathname);
    return Response.json([{ is_processing: true }]);
  }, async url => {
    await expect(review(two, url, "fixture", signal, true)).rejects.toThrow("busy");
  });
  expect(paths).toEqual(["/slots"]);
});

test("semantic candidates include disjoint descriptions once and ignore absent or identical endpoints", async () => {
  const skills = [
    { name: "books", description: "Repair missing index" },
    { name: "catalog", description: "Restore lost entries" },
    { name: "other", description: "private-topic" },
  ];
  await withModel(async req => {
    const request = await req.text();
    expect(request).not.toContain("private-topic");
    return answer('{"duplicates":[1]}');
  }, async url => {
    const result = await review(skills, url, "fixture", signal, false, undefined, [
      ["books", "catalog"], ["catalog", "books"], ["other", "other"], ["absent", "other"],
    ]);
    expect(result).toEqual({ compared: 1, pairs: [["books", "catalog"]] });
  });
});

test("at capacity the cursor reaches unseen tail pairs before evicted head pairs", async () => {
  const skills = Array.from({ length: 92 }, (_, i) => ({ name: `entry-${i}`, description: "Book repair" }));
  const initial = new ReviewHistory(skills);
  const keys = skills.flatMap((a, i) => skills.slice(i + 1).map(b => initial.key(a.name, b.name))).sort();
  const history = new ReviewHistory(skills, {
    rows: keys.slice(64, 4160).map(key => [key, 1, false]), partial: 0,
  });
  const seen: string[] = [];
  await withModel(async req => {
    const request = JSON.parse(await req.text());
    for (const { a, b } of JSON.parse(request.messages[1].content)) seen.push(history.key(a.name, b.name));
    return answer('{"duplicates":[]}');
  }, async url => {
    const result = await review(skills, url, "fixture", signal, false, history);
    expect(seen.slice(0, 26)).toEqual(keys.slice(4160));
    expect(result.compared).toBe(4096);
  });
});

test("slot parsing failures do not expose model output", async () => {
  await withModel(() => new Response("private-slot-details"), async url => {
    await expect(review(two, url, "fixture", signal, true)).rejects.toThrow(/^Invalid local model slot response$/);
  });
});
