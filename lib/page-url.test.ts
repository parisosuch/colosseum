import { afterEach, beforeEach, expect, test } from "bun:test";

import { appBaseUrl, blockPageUrls, channelPageUrl } from "./page-url";

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.BETTER_AUTH_URL;
  process.env.BETTER_AUTH_URL = "https://colosseum.example/";
});
afterEach(() => {
  if (saved === undefined) delete process.env.BETTER_AUTH_URL;
  else process.env.BETTER_AUTH_URL = saved;
});

test("the base URL drops a trailing slash and falls back to localhost", () => {
  expect(appBaseUrl()).toBe("https://colosseum.example");
  delete process.env.BETTER_AUTH_URL;
  expect(appBaseUrl()).toBe("http://localhost:3000");
});

test("a channel links to /{owner-handle}/{id}", () => {
  expect(channelPageUrl("studio", 12)).toBe("https://colosseum.example/studio/12");
});

test("a block links to its page, and only an html block gets a full-page link", () => {
  expect(blockPageUrls({ id: 7, type: "text", channel_id: 12 }, "studio")).toEqual({
    page_url: "https://colosseum.example/studio/12/7",
    full_page_url: null,
  });
  expect(blockPageUrls({ id: 8, type: "html", channel_id: 12 }, "studio")).toEqual({
    page_url: "https://colosseum.example/studio/12/8",
    full_page_url: "https://colosseum.example/studio/12/8/full",
  });
});
