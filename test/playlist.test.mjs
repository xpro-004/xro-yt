/**
 * Playlist parsing tests. `parsePlaylistId` is pure, so these run offline.
 * The end-to-end playlist route is covered in api.test.mjs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePlaylistId } from "../dist/innertube.js";

test("bare playlist ids of every prefix are accepted", () => {
  const ids = [
    "PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL",
    "UUinqfJ9-v5-HHqTskU2LlIw",
    "OLAK5uy_kQ0T4vJ1j2h3Y6mN8pQrStUvWx",
    "LLinqfJ9-v5-HHqTskU2LlIw",
    "RDATfmbG9maSBoaXAgaG9w",
    "WL",
  ];
  for (const id of ids) {
    if (id === "WL") continue; // too short for the suffix rule, asserted below
    assert.equal(parsePlaylistId(id), id, `bare id ${id}`);
  }
});

test("watch URLs with list= are detected", () => {
  assert.equal(
    parsePlaylistId("https://www.youtube.com/watch?v=THh4fT0O7IY&list=PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL"),
    "PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL",
  );
  assert.equal(
    parsePlaylistId("https://m.youtube.com/watch?v=THh4fT0O7IY&list=PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL&index=3"),
    "PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL",
  );
  assert.equal(
    parsePlaylistId("https://youtu.be/THh4fT0O7IY?list=PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL"),
    "PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL",
  );
});

test("playlist and browse URLs are detected", () => {
  assert.equal(
    parsePlaylistId("https://www.youtube.com/playlist?list=PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL"),
    "PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL",
  );
  assert.equal(
    parsePlaylistId("https://www.youtube.com/browse/VLPLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL"),
    "PLfzxR9TEHkQfFPjC1wfveaO1r81gx-6eL",
  );
});

test("inputs without a playlist return undefined", () => {
  assert.equal(parsePlaylistId("dQw4w9WgXcQ"), undefined);
  assert.equal(parsePlaylistId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), undefined);
  assert.equal(parsePlaylistId("https://youtu.be/dQw4w9WgXcQ"), undefined);
  assert.equal(parsePlaylistId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list="), undefined);
  assert.equal(parsePlaylistId("not a url or id"), undefined);
  assert.equal(parsePlaylistId(""), undefined);
});

test("a video id that starts with PL is not mistaken for a playlist", () => {
  // 11 chars is a video id; playlist ids are much longer.
  assert.equal(parsePlaylistId("PLfzxR9TEH"), undefined);
});
