import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { DouyinAdapter } from "../../src/platform/douyin/index.js";

it("preserves Douyin roomStore when optional webpage backup data exceeds the native payload limit", () => {
  const source = readFileSync(new URL(
    "../../../frontend/src-tauri/src/platform/douyin/douyin_room.js", import.meta.url,
  ), "utf8");
  const flight = (data: unknown) => `self.__pace_f.push([1,${JSON.stringify(JSON.stringify(data))}])`;
  const main = flight({ roomStore: { padding: "主".repeat(330_000) } });
  const large = flight({ backup_push_id: 1, backup: { padding: "备".repeat(25_000) } });
  const paired = flight({ common: { main_push_id: 1 }, data: { origin: { main: { flv: "a", hls: "b" } } } });
  const small = flight({ backup_push_id: 2, backup: { flv: "https://backup.douyincdn.com/live.flv" } });
  const window = {} as { __lrDouyinPage: { snapshot(): string } };
  runInNewContext(source, {
    window,
    location: { origin: "https://live.douyin.com", pathname: "/123456" },
    document: { readyState: "complete", scripts: [large, main, small, paired].map(text => ({ text })), addEventListener() {} },
    XMLHttpRequest: class { send() {} },
    TextEncoder,
  });
  expect(window.__lrDouyinPage.snapshot()).toBe(`<script>${main}</script><script>${small}</script><script>${paired}</script>`);
});

it("passes the offline anchor through the desktop snapshot without unrelated user fields", () => {
  const source = readFileSync(new URL(
    "../../../frontend/src-tauri/src/platform/douyin/douyin_room.js", import.meta.url,
  ), "utf8");
  const window = {} as { __lrDouyinPage: { snapshot(): string } };
  const user = { nickname: "主播", avatar_large: { url_list: ["https://p9.douyinpic.com/avatar.jpeg"] } };
  class Request {
    status = 200;
    responseURL = "https://live.douyin.com/webcast/room/web/enter/?web_rid=123456";
    responseType = "json";
    response = { status_code: 0, data: { data: [], user: { ...user, extra: "unused" } } };
    addEventListener(_type: string, listener: () => void) { listener(); }
    send() {}
  }
  runInNewContext(source, {
    window, URL, TextEncoder, XMLHttpRequest: Request,
    location: { origin: "https://live.douyin.com", pathname: "/123456" },
    document: { scripts: [], addEventListener() {} },
  });
  new Request().send();
  expect(JSON.parse(window.__lrDouyinPage.snapshot())).toEqual({ status_code: 0, data: { data: [], user } });
});

function mockFetcher(resolver: (url: string) => unknown): typeof fetch {
  return async (url) =>
    new Response(JSON.stringify(resolver(String(url))), {
      status: 200,
      headers: { "content-type": "application/json" },
    }) as unknown as Response;
}

function statusFetcher(status: number): typeof fetch {
  return async () => new Response("", { status }) as unknown as Response;
}

function livePayload(overrides: Record<string, unknown> = {}): unknown {
  return {
    status_code: 0,
    data: {
      data: [
        {
          id: "123456",
          status: 2,
          title: "抖音直播间",
          user: { nickname: "抖音主播" },
          stream_url: {
            flv_pull_url: {
              FULL_HD1: "https://pull.example.com/full.flv",
              HD1: "https://pull.example.com/hd1.flv",
              SD1: "https://pull.example.com/sd1.flv",
              SD2: "https://pull.example.com/sd2.flv",
            },
            default_resolution: "FULL_HD1",
          },
          ...overrides,
        },
      ],
    },
  };
}

describe("DouyinAdapter", () => {
  it.each([
    ["https://pull-hls.douyincdn.com/live/stream_hd.m3u8?sig=1", true],
    ["https://pull-hls-f1.douyinliving.com/live/stream_hd/playlist.m3u8?sig=2", true],
    ["https://pull-hls.douyincdn.com/live/stream_ld.m3u8", false],
    ["https://pull-hls.douyincdn.com.invalid/live/stream_hd.m3u8", false],
    ["https://user@pull-hls.douyincdn.com/live/stream_hd.m3u8", false],
  ] as const)("pairs an explicit HLS map only with the selected stream: %s", async (url, valid) => {
    const adapter = new DouyinAdapter(mockFetcher(() => livePayload({ stream_url: {
      flv_pull_url: { FULL_HD1: "https://pull-flv.douyincdn.com/live/stream_hd.flv" },
      hls_pull_url_map: { FULL_HD1: url },
    } })));
    const stream = await adapter.getStreamUrl("https://live.douyin.com/123456", "original", "sessionid=test");
    expect(stream.recoveryPlaylists).toEqual(valid ? [url] : undefined);
  });
  it.each(["compatible", "different codec", "different main", "no backup"] as const)(
    "collects only an explicit same-quality FLV backup from separate webpage data: %s",
    async scenario => {
      const room = "https://live.douyin.com/123456";
      const cookie = "sessionid=valid; ttwid=visitor";
      const primary = "https://pull-flv-f11.douyinliving.com/stage/live.flv?legacy=1";
      const backup = "http://pull-flv-f6.douyinliving.com/stage/live.flv?signature=backup";
      const params = { VCodec: "h264", resolution: "1080x1920", vbitrate: 8_851_456 };
      const streamData = {
        common: { main_push_id: 819, backup_push_id: 819 },
        data: { origin: {
          main: {
            flv: scenario === "different main" ? primary.replace("/live.flv", "/other.flv") : primary.replace("legacy=1", "sdk=1"),
            hls: "https://pull-hls-f11.douyinliving.com/stage/live.m3u8?sig=one",
            sdk_params: JSON.stringify(params),
          },
          ...(scenario === "no backup" ? {} : { backup: {
            flv: backup,
            sdk_params: JSON.stringify({ ...params, VCodec: scenario === "different codec" ? "h265" : "h264" }),
          } }),
        } },
      };
      const entry = {
        id_str: "7707304016658909967", title: "直播标题", status: 2, owner: { nickname: "主播" },
        stream_url: { flv_pull_url: { FULL_HD1: primary } },
      };
      const state = [{ state: { roomStore: { roomInfo: { room: entry } } } }];
      const flight = (value: string) => `<script>self.__pace_f.push([1,${JSON.stringify(value)}])</script>`;
      const html = flight(JSON.stringify(streamData)) + flight(`0:${JSON.stringify(state)}`);
      const adapter = new DouyinAdapter(async url => String(url) === room
        ? new Response(html, { headers: { "Content-Type": "text/html" } }) : new Response(""));
      const live = await adapter.resolveRecordingSource(room, "original", cookie);
      expect(live.status).toBe("live");
      if (live.status !== "live") throw new Error("expected live");
      expect(live.stream.url).toBe(primary);
      const expected = scenario === "compatible" ? [backup] : undefined;
      expect(live.stream.alternateUrls).toEqual(expected);
      expect(live.stream.recoveryPlaylists).toEqual(scenario === "different main" ? undefined :
        ["https://pull-hls-f11.douyinliving.com/stage/live.m3u8?sig=one"]);
      const detection = await adapter.checkLiveStatus(room, cookie);
      expect(adapter.getStreamUrlFromStatus(room, "original", cookie, detection)?.alternateUrls).toEqual(expected);
    },
  );

  it.each([
    'https://www.douyin.com/root/live/123456',
    ' https://www.douyin.com/root/live/123456/?from=web#live ',
    'http://www.douyin.com/root/live/123456',
    'https://live.douyin.com/123456/?from=web#live',
  ])('accepts and canonicalizes the room link %s', (url) => {
    const adapter = new DouyinAdapter();
    expect(adapter.validateUrl(url)).toBe(true);
    expect(adapter.parseRoomId(url)).toBe('123456');
    expect(adapter.normalizeUrl(url)).toBe('https://live.douyin.com/123456');
  });

  it.each([
    'https://www.douyin.com/root/live/abc',
    'https://www.douyin.com/root/live/',
    'https://www.douyin.com/root/live/123abc',
    'https://www.douyin.com/root/live/123/extra',
    'https://live.douyin.com/123abc',
    'https://www.douyin.com/video/123',
    'https://www.douyin.com.evil.test/root/live/123',
  ])('rejects non-room links %s', (url) => {
    const adapter = new DouyinAdapter();
    expect(adapter.validateUrl(url)).toBe(false);
    expect(adapter.parseRoomId(url)).toBeNull();
  });

  it('uses the root/live room id for status checks and stream resolution', async () => {
    const roomIds: Array<string | null> = [];
    const adapter = new DouyinAdapter(mockFetcher((url) => {
      if (url.includes('/webcast/room/web/enter')) {
        roomIds.push(new URL(url).searchParams.get('web_rid'));
      }
      return livePayload({ user: { nickname: '主播', avatar_large: { url_list: ['https://p9.douyinpic.com/avatar.jpeg'] } } });
    }));
    const url = 'https://www.douyin.com/root/live/123456?from=web';
    expect((await adapter.checkLiveStatus(url, 'sessionid=x')).status).toBe('live');
    expect((await adapter.getStreamUrl(url, '720p', 'sessionid=x')).url).toBe('https://pull.example.com/sd2.flv');
    expect((await adapter.resolveRecordingSource(url, '720p', 'sessionid=x')).status).toBe('live');
    expect(roomIds).toEqual(['123456', '123456', '123456']);
  });

  it("validates, normalizes and parses room urls", () => {
    const a = new DouyinAdapter();
    expect(a.validateUrl("https://live.douyin.com/123")).toBe(true);
    expect(a.validateUrl("https://live.douyin.com/abc")).toBe(false);
    expect(a.validateUrl("https://example.com/123")).toBe(false);
    expect(a.normalizeUrl("https://live.douyin.com/9/?x=1#t")).toBe(
      "https://live.douyin.com/9",
    );
    expect(a.parseRoomId("https://live.douyin.com/123456?x=1")).toBe("123456");
    expect(a.parseRoomId("https://example.com/1")).toBeNull();
  });

  it("reports live with session id, title, displayName and qualities", async () => {
    const a = new DouyinAdapter(mockFetcher(() => livePayload()));
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(result.status).toBe("live");
    expect(result.streamSessionId).toBe("123456");
    expect(result.streamTitle).toBe("抖音直播间");
    expect(result.displayName).toBe("抖音主播");
    expect(result.availableQualities).toEqual([
      "original",
      "1080p",
      "540p",
      "720p",
    ]);
  });

  it("uses the enter API's 1080px avatar_large URL without a second page request", async () => {
    const a = new DouyinAdapter(
      mockFetcher(() =>
        livePayload({
          user: {
            nickname: "抖音主播",
            avatar_thumb: {
              url_list: ["https://p3.douyinpic.com/img/a~c5_100x100.jpeg"],
            },
            avatar_large: {
              url_list: ["https://p9.douyinpic.com/img/a~c5_1080x1080.jpeg"],
            },
          },
        }),
      ),
    );
    await expect(
      a.checkLiveStatus("https://live.douyin.com/123456", "sessionid=x"),
    ).resolves.toMatchObject({
      avatarUrl: "https://p9.douyinpic.com/img/a~c5_1080x1080.jpeg",
    });
  });

  it("昵称解析不到时用房间号占位，绝不用直播间标题冒充主播昵称（添加房间显示名回归）", async () => {
    // enter 缺 user.nickname 且页面解析不到昵称：以前 displayName 会用 title 兜底，
    // 添加房间后「显示名」就变成了当场的直播标题。昵称只能来自昵称源，取不到就用占位。
    const a = new DouyinAdapter(mockFetcher(() => livePayload({ user: {} })));
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(result.status).toBe("live");
    expect(result.displayName).toBe("douyin_123456");
    expect(result.displayName).not.toBe("抖音直播间");
    expect(result.streamTitle).toBe("抖音直播间");
    expect(result.titleSource).toBe("placeholder");
    expect(result.titleFallbackUsed).toBe(true);
  });

  it("resolves anchor nickname from the room page when enter API lacks user.nickname (验收 #2a)", async () => {
    // 抖音接口结构变更：enter 不再返回 user.nickname → 从直播间页面 data-anchor-info 解析主播昵称。
    // 匿名请求直播间页面会被挡在“验证码中间页”（页面里没有 data-anchor-info），所以必须带上会话 Cookie。
    let pageCookie: string | undefined;
    const fetcher = (async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/webcast/room/web/enter")) {
        return new Response(JSON.stringify(livePayload({ user: {} })), {
          status: 200,
        });
      }
      pageCookie = (init?.headers as Record<string, string> | undefined)
        ?.Cookie;
      return new Response(
        `<html><body><div data-anchor-info="{&quot;nickname&quot;:&quot;青泠&quot;,&quot;avatar&quot;:&quot;x&quot;}">x</div></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as typeof fetch;
    const a = new DouyinAdapter(fetcher);
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(result.status).toBe("live");
    expect(result.displayName).toBe("青泠");
    expect(result.streamTitle).toBe("抖音直播间");
    expect(result.titleSource).toBe("adapter");
    expect(pageCookie).toBe("sessionid=x");
  });

  it.each([
    { status_code: 0, data: { data: [] } },
    { status_code: 30003, data: { message: "room has finished" } },
    livePayload({ status: 4 }),
  ])("recovers an offline avatar once from the room page (%#)", async payload => {
    const room = "https://live.douyin.com/123456";
    const avatar = "https://p9.douyinpic.com/avatar.jpeg";
    const fetcher = vi.fn(async (url: unknown) => String(url) === room
      ? new Response(`<div data-anchor-info="{&quot;avatar&quot;:&quot;${avatar}&quot;}"></div>`)
      : Response.json(payload));
    const adapter = new DouyinAdapter(fetcher);
    for (let i = 0; i < 2; i++)
      expect(await adapter.checkLiveStatus(room, "sessionid=x")).toMatchObject({ status: "offline", avatarUrl: avatar });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("keeps offline anchor data outside the room list without fetching HTML", async () => {
    const avatar = "https://p9.douyinpic.com/avatar.jpeg";
    const fetcher = vi.fn(mockFetcher(() => ({ status_code: 0, data: {
      data: [], user: { nickname: "主播", avatar_thumb: { url_list: [avatar] } },
    } })));
    const adapter = new DouyinAdapter(fetcher);
    expect(await adapter.checkLiveStatus("https://live.douyin.com/123456", "sessionid=x"))
      .toMatchObject({ status: "offline", displayName: "主播", avatarUrl: avatar });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("selects the matching offline roomStore anchor even without a room entry", async () => {
    const room = "https://live.douyin.com/123456";
    const state = ["123456", "999999"].map(web_rid => ({ state: { roomStore: { roomInfo: {
      web_rid, anchor: { nickname: "主播", avatar_medium: { url_list: [`https://p9.douyinpic.com/${web_rid}.jpeg`] } },
    } } } }));
    const html = `<script>self.__pace_f.push([1,${JSON.stringify("0:" + JSON.stringify(state))}])</script>`;
    const adapter = new DouyinAdapter(async url => String(url) === room
      ? new Response(html) : Response.json({ status_code: 0, data: {} }));
    expect(await adapter.checkLiveStatus(room, "sessionid=x")).toMatchObject({
      status: "offline", displayName: "主播", avatarUrl: "https://p9.douyinpic.com/123456.jpeg",
    });
  });

  it("limits failed offline lookups and ignores unrelated avatars", async () => {
    const room = "https://live.douyin.com/123456";
    const fetcher = vi.fn(async (url: unknown) => String(url) === room
      ? new Response('<script>{"avatar_large":{"url_list":["https://example.com/other"]}}</script>')
      : Response.json({ status_code: 0, data: {} }));
    const adapter = new DouyinAdapter(fetcher);
    for (let i = 0; i < 2; i++)
      expect(await adapter.checkLiveStatus(room, "sessionid=x")).toEqual({ status: "offline" });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("reports offline for an explicit offline status", async () => {
    const a = new DouyinAdapter(mockFetcher(() => livePayload({ status: 4 })));
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(result.status).toBe("offline");
  });

  it("does not report offline for a room entry without a status", async () => {
    const adapter = new DouyinAdapter(mockFetcher(() => livePayload({ status: undefined })));
    const room = "https://live.douyin.com/123456";
    expect(await adapter.checkLiveStatus(room, "sessionid=x")).toMatchObject({ status: "error" });
    expect(await adapter.resolveRecordingSource(room, "original", "sessionid=x")).not.toMatchObject({ status: "offline" });
  });

  it("treats a newly-live room without a stream url as a retryable platform delay, not an authorization failure", async () => {
    const a = new DouyinAdapter(
      mockFetcher(() => livePayload({ stream_url: {} })),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("NETWORK_UNAVAILABLE");
    expect(result.error?.retryable).toBe(true);
    expect(result.error?.message).toContain("正在等待平台生成流地址");
  });

  it("rechecks once when a room transitions from offline to live before its stream url is ready", async () => {
    let requests = 0;
    const a = new DouyinAdapter(async () => {
      requests += 1;
      return new Response(
        JSON.stringify(
          requests === 1 ? livePayload({ stream_url: {} }) : livePayload(),
        ),
        { status: 200 },
      ) as unknown as Response;
    });

    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(requests).toBe(2);
    expect(result.status).toBe("live");
  });

  it("maps network failures to NETWORK_UNAVAILABLE", async () => {
    const a = new DouyinAdapter(() =>
      Promise.reject(new TypeError("fetch failed")),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("NETWORK_UNAVAILABLE");
    expect(result.error?.retryable).toBe(true);
  });

  it("retries a transient upstream HTTP failure instead of reporting PLATFORM_CHANGED", async () => {
    let requests = 0;
    const a = new DouyinAdapter(async () => {
      requests += 1;
      return requests === 1
        ? (new Response("", { status: 503 }) as unknown as Response)
        : (new Response(JSON.stringify(livePayload()), {
            status: 200,
          }) as unknown as Response);
    });

    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=valid",
    );
    expect(requests).toBe(2);
    expect(result.status).toBe("live");
  });

  it("reports persistent 429/5xx as retryable network failure, not PLATFORM_CHANGED", async () => {
    const a = new DouyinAdapter(
      async () => new Response("", { status: 429 }) as unknown as Response,
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=valid",
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("NETWORK_UNAVAILABLE");
    expect(result.error?.retryable).toBe(true);
  });

  it("returns error for an invalid url", async () => {
    const a = new DouyinAdapter(mockFetcher(() => livePayload()));
    const result = await a.checkLiveStatus("https://example.com/1");
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("ROOM_LINK_INVALID");
  });

  it("getStreamUrl picks the requested quality and falls back gracefully", async () => {
    const a = new DouyinAdapter(mockFetcher(() => livePayload()));
    const original = await a.getStreamUrl(
      "https://live.douyin.com/123456",
      "original",
      "sessionid=x",
    );
    expect(original.url).toBe("https://pull.example.com/full.flv");
    expect(original.format).toBe("flv");
    expect(original.actualQuality).toBe("original");
    expect(original.headers?.["Referer"]).toBe(
      "https://live.douyin.com/123456",
    );

    const hd1 = await a.getStreamUrl(
      "https://live.douyin.com/123456",
      "1080p",
      "sessionid=x",
    );
    expect(hd1.url).toBe("https://pull.example.com/hd1.flv");
    expect(hd1.actualQuality).toBe("1080p");

    const sd1 = await a.getStreamUrl(
      "https://live.douyin.com/123456",
      "540p",
      "sessionid=x",
    );
    expect(sd1.url).toBe("https://pull.example.com/sd1.flv");
    expect(sd1.actualQuality).toBe("540p");

    const sd2 = await a.getStreamUrl(
      "https://live.douyin.com/123456",
      "720p",
      "sessionid=x",
    );
    expect(sd2.url).toBe("https://pull.example.com/sd2.flv");
    expect(sd2.actualQuality).toBe("720p");
  });

  it.each([
    [{ SD1: "https://pull.example.com/540.flv" }, "540p"],
    [{ MD: "https://pull.example.com/360.flv", SD2: "https://pull.example.com/720.flv" }, "360p"],
    [{ SD2: "https://pull.example.com/720.flv" }, "720p"],
  ] as const)("reports the actual quality when requesting 540p: %j", async (flv, actualQuality) => {
    const adapter = new DouyinAdapter(mockFetcher(() => livePayload({ stream_url: { flv_pull_url: flv } })));
    expect(await adapter.getStreamUrl("https://live.douyin.com/123456", "540p", "sessionid=x"))
      .toMatchObject({ actualQuality, url: Object.values(flv)[0] });
  });

  it("reports the actual fallback for a legacy 360p request", async () => {
    const adapter = new DouyinAdapter(mockFetcher(() => livePayload()));
    expect(await adapter.getStreamUrl("https://live.douyin.com/123456", "360p", "sessionid=x"))
      .toMatchObject({ actualQuality: "540p", url: "https://pull.example.com/sd1.flv" });
  });

  it("getStreamUrl reports a retryable platform delay when a newly-live room has no stream url", async () => {
    const a = new DouyinAdapter(
      mockFetcher(() => livePayload({ stream_url: {} })),
    );
    await expect(
      a.getStreamUrl(
        "https://live.douyin.com/123456",
        "original",
        "sessionid=x",
      ),
    ).rejects.toMatchObject({
      code: "NETWORK_UNAVAILABLE",
      retryable: true,
    });
  });

  it("preserves authorization when the direct request returns no data", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) =>
      String(url).includes("/webcast/")
        ? new Response("")
        : new Response("<html>请登录</html>", { headers: { "Content-Type": "text/html" } })
    );
    const a = new DouyinAdapter(fetcher);
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(result.status).toBe("error");
    expect(result.error).toMatchObject({ code: "NETWORK_UNAVAILABLE", retryable: true });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("retries the API if the room page has no data after an empty response", async () => {
    const room = "https://live.douyin.com/123456";
    const a = "sessionid=a; ttwid=visitor-a";
    const b = "sessionid=b; ttwid=visitor-b";
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => Response.json(livePayload()))
      .mockImplementationOnce(async () => new Response(""))
      .mockImplementationOnce(async () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }))
      .mockImplementationOnce(async () => Response.json(livePayload()));
    const adapter = new DouyinAdapter(fetcher);

    await expect(adapter.getStreamUrl(room, "original", a)).resolves.toMatchObject({ format: "flv" });
    await expect(adapter.getStreamUrl(room, "original", b)).resolves.toMatchObject({ format: "flv" });
    expect(fetcher.mock.calls.map(([input, init]) => [
      String(input) === room ? "html" : "api", new Headers(init?.headers).get("Cookie"),
    ])).toEqual([["api", a], ["api", b], ["html", b], ["api", b]]);
  });

  it("uses room data from HTML immediately after the first empty response", async () => {
    const room = "https://live.douyin.com/123456";
    const a = "sessionid=a; ttwid=visitor-a";
    const b = "sessionid=b; ttwid=visitor-b";
    const entry = {
      id_str: "7707304016658909967", title: '直播 "标题"', status: 2,
      stream_url: { flv_pull_url: { FULL_HD1: "https://pull.example.com/full.flv" } },
    };
    const state = [{ state: { roomStore: { roomInfo: { room: entry } } } }];
    const html = `<div data-anchor-info="{&quot;nickname&quot;:&quot;抖音主播&quot;}"></div><script>self.__pace_f.push([1,${JSON.stringify(`0:${JSON.stringify(state)}`)}])</script>`;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const cookie = new Headers(init?.headers).get("Cookie");
      if (String(input) === room) {
        expect(cookie).toBe(b);
        expect(init?.redirect).toBe("error");
        return new Response(html, { headers: { "Content-Type": "text/html" } });
      }
      expect(String(input)).toContain("/webcast/room/web/enter/");
      return cookie === a ? Response.json(livePayload()) : new Response("");
    });
    const adapter = new DouyinAdapter(fetcher);

    await expect(adapter.getStreamUrl(room, "original", a)).resolves.toMatchObject({ format: "flv" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(adapter.checkLiveStatus(room, b)).resolves.toMatchObject({
      status: "live", streamSessionId: entry.id_str, streamTitle: entry.title, displayName: "抖音主播",
    });
    await expect(adapter.getStreamUrl(room, "original", b)).resolves.toMatchObject({
      url: entry.stream_url.flv_pull_url.FULL_HD1, streamSessionId: entry.id_str,
    });
    await expect(adapter.resolveRecordingSource(room, "original", b)).resolves.toMatchObject({ status: "live" });
    expect(fetcher.mock.calls.map(([input]) => String(input) === room ? "html" : "api"))
      .toEqual(["api", "api", "html", "api", "html", "api", "html"]);
  });

  it.each(["live", "offline", "wrong-room", "wrong-anchor", "missing-stream"] as const)(
    "checks the share API after an empty response and an HTML page with only an anchor: %s",
    async (scenario) => {
      const webRoomId = "56003874638";
      const room = `https://live.douyin.com/${webRoomId}`;
      const secUid = "test-anchor-id";
      const cookie = "sessionid=valid; ttwid=visitor";
      const id = "7707304016658909967";
      const flv = "http://pull.example.com/live.flv";
      const roomInfo = { web_rid: webRoomId, roomId: "", anchor: { sec_uid: secUid } };
      const state = [{ state: { roomStore: { roomInfo } } }];
      const html = `<script>self.__pace_f.push([1,${JSON.stringify(`0:${JSON.stringify(state)}`)}])</script>`;
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname === "webcast.amemv.com") {
          expect(url.pathname).toBe("/webcast/room/reflow/info/");
          expect(url.searchParams.get("room_id")).toBe(webRoomId);
          expect(url.searchParams.get("sec_user_id")).toBe(secUid);
          expect(new Headers(init?.headers).has("Cookie")).toBe(false);
          expect(init?.redirect).toBe("error");
          return Response.json({ status_code: 0, data: { room: {
            id_str: id,
            title: "直播标题",
            status: scenario === "offline" ? 4 : 2,
            owner: {
              web_rid: scenario === "wrong-room" ? "999999" : webRoomId,
              sec_uid: scenario === "wrong-anchor" ? "other-anchor" : secUid,
              nickname: "主播",
              avatar_thumb: { url_list: ["https://image.example.com/avatar"] },
            },
            stream_url: { flv_pull_url: scenario === "missing-stream" ? {} : { HD1: flv } },
          } } });
        }
        expect(new Headers(init?.headers).get("Cookie")).toBe(cookie);
        if (String(input) === room) return new Response(html, { headers: { "Content-Type": "text/html" } });
        return new Response("");
      });
      const adapter = new DouyinAdapter(fetcher);
      const result = await adapter.checkLiveStatus(room, cookie);
      if (scenario === "live") {
        expect(result).toMatchObject({ status: "live", streamSessionId: id, availableQualities: ["1080p"] });
        expect(adapter.getStreamUrlFromStatus(room, "1080p", cookie, result))
          .toMatchObject({ url: flv, format: "flv", streamSessionId: id });
        await expect(adapter.resolveRecordingSource(room, "1080p", cookie))
          .resolves.toMatchObject({ status: "live", stream: { url: flv, format: "flv", streamSessionId: id } });
        expect(fetcher).toHaveBeenCalledTimes(6);
      } else if (scenario === "offline") {
        expect(result).toMatchObject({ status: "offline", displayName: "主播", avatarUrl: "https://image.example.com/avatar" });
        expect(fetcher).toHaveBeenCalledTimes(3);
      } else {
        expect(result).toMatchObject({
          status: "error", error: { details: { reason: "douyin-enter-no-data" } },
        });
        expect(fetcher).toHaveBeenCalledTimes(4);
      }
    },
  );

  it("uses the official room response for detection, stream lookup and the full internal room ID", async () => {
    const room = "https://live.douyin.com/123456";
    const cookie = "sessionid=current; ttwid=visitor";
    const id = "7707304016658909967";
    const adapter = new DouyinAdapter(mockFetcher(() => livePayload({ id: undefined, id_str: id })));

    await expect(adapter.checkLiveStatus(room, cookie)).resolves.toMatchObject({ status: "live", streamSessionId: id });
    await expect(adapter.getStreamUrl(room, "original", cookie)).resolves.toMatchObject({ format: "flv", streamSessionId: id });
    await expect(adapter.resolveRecordingSource(room, "original", cookie)).resolves.toMatchObject({ status: "live" });
    await expect(adapter.getDanmakuRoomId(room, cookie)).resolves.toBe(id);
  });

  it("uses a recent detection once for cold preview with the requested quality and full signed URL", async () => {
    const room = "https://live.douyin.com/123456";
    const cookie = "sessionid=valid";
    const url = "https://pull.example.com/720.flv?sign=full%2Bsignature&expire=100";
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json(livePayload({
        id_str: "7707304016658909967",
        stream_url: { flv_pull_url: { FULL_HD1: "https://pull.example.com/full.flv", SD2: url } },
      })))
      .mockResolvedValueOnce(Response.json(livePayload()));
    const adapter = new DouyinAdapter(fetcher);
    await adapter.checkLiveStatus(room, cookie);

    await expect(adapter.resolvePreviewSource(room, "720p", cookie)).resolves.toMatchObject({
      status: "live", reusedDetection: true,
      stream: { url, actualQuality: "720p", streamSessionId: "7707304016658909967", headers: { Referer: room } },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await adapter.resolvePreviewSource(room, "720p", cookie)).not.toHaveProperty("reusedDetection");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("refreshes a cache hit whose signed URL is already past its Unix expiry", async () => {
    const room = "https://live.douyin.com/123456";
    const cookie = "sessionid=valid";
    const expire = Math.floor(Date.now() / 1000) - 1;
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json(livePayload({
        stream_url: { flv_pull_url: { FULL_HD1: `https://pull.example.com/old.flv?sign=example&expire=${expire}` } },
      })))
      .mockResolvedValueOnce(Response.json(livePayload()));
    const adapter = new DouyinAdapter(fetcher);
    await adapter.checkLiveStatus(room, cookie);

    const source = await adapter.resolvePreviewSource(room, "original", cookie);
    expect(source).toMatchObject({ status: "live", stream: { url: "https://pull.example.com/full.flv" } });
    expect(source).not.toHaveProperty("reusedDetection");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not republish an older live detection after a newer offline result", async () => {
    const room = "https://live.douyin.com/123456";
    const cookie = "sessionid=valid";
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json(livePayload()))
      .mockResolvedValueOnce(Response.json(livePayload({
        status: 4,
        user: { nickname: "抖音主播", avatar_thumb: { url_list: ["https://img.example.com/avatar"] } },
      })))
      .mockResolvedValueOnce(Response.json(livePayload({ status: 4 })));
    const adapter = new DouyinAdapter(fetcher);
    let resolveProfile!: (profile: { name: string; avatar: null }) => void;
    const pendingProfile = new Promise<{ name: string; avatar: null }>(resolve => { resolveProfile = resolve; });
    const profile = vi.spyOn(adapter, "fetchAnchorProfile").mockReturnValueOnce(pendingProfile);

    const olderDetection = adapter.checkLiveStatus(room, cookie);
    await vi.waitFor(() => expect(profile).toHaveBeenCalledOnce());
    await expect(adapter.checkLiveStatus(room, cookie)).resolves.toMatchObject({ status: "offline" });
    resolveProfile({ name: "抖音主播", avatar: null });
    await olderDetection;

    await expect(adapter.resolvePreviewSource(room, "original", cookie)).resolves.toEqual({ status: "offline" });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each(["just before expiry", "expired", "new authorization", "different cookie", "later offline check"] as const)(
    "reuses only a current detection for preview: %s",
    async (scenario) => {
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        const room = "https://live.douyin.com/123456";
        const cookie = "sessionid=valid";
        let revision = 0;
        const fetcher = vi.fn().mockImplementation(async () => Response.json(livePayload()));
        const adapter = new DouyinAdapter(fetcher, undefined, undefined, () => revision);
        await adapter.checkLiveStatus(room, cookie);
        if (scenario === "just before expiry") vi.advanceTimersByTime(119_999);
        if (scenario === "expired") vi.advanceTimersByTime(120_000);
        if (scenario === "new authorization") revision++;
        if (scenario === "later offline check") {
          fetcher.mockResolvedValueOnce(Response.json(livePayload({ status: 4 })));
          await expect(adapter.checkLiveStatus(room, cookie)).resolves.toMatchObject({ status: "offline" });
        }
        const result = await adapter.resolvePreviewSource(
          room, "original", scenario === "different cookie" ? "sessionid=other" : cookie,
        );
        expect(result).toMatchObject({ status: "live" });
        if (scenario === "just before expiry") {
          expect(result).toHaveProperty("reusedDetection", true);
          expect(fetcher).toHaveBeenCalledTimes(1);
        } else {
          expect(result).not.toHaveProperty("reusedDetection");
          const pageCalls = fetcher.mock.calls.filter(([url]) => String(url) === room);
          expect(pageCalls).toHaveLength(scenario === "later offline check" ? 1 : 0);
          expect(fetcher.mock.calls.length - pageCalls.length).toBe(scenario === "later offline check" ? 3 : 2);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("resolves the internal room ID for danmaku before FLV URLs are ready", async () => {
    const adapter = new DouyinAdapter(mockFetcher(() => livePayload({ id_str: "7707304016658909967", stream_url: undefined })));
    await expect(adapter.getDanmakuRoomId("https://live.douyin.com/123456", "sessionid=b"))
      .resolves.toBe("7707304016658909967");
  });

  it("does not treat a transient 10011 as an expired cookie", async () => {
    // `10011` 也会携带“服务繁忙，请稍后重试”，此时设置页的登录态仍有效；
    // 不能以一次房间检测熔断所有房间并要求重新授权。
    const a = new DouyinAdapter(
      mockFetcher(() => ({
        status_code: 10011,
        data: {
          message: "Request params error",
          prompts: "当前服务繁忙，请稍后重试",
        },
      })),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=expired",
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("NETWORK_UNAVAILABLE");
    expect(result.error?.retryable).toBe(true);
  });

  it("keeps the global re-authorization path for an explicit expired-session response", async () => {
    const a = new DouyinAdapter(
      mockFetcher(() => ({ status_code: 8, data: { message: "请先登录" } })),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=expired",
    );
    expect(result.status).toBe("restricted");
    expect(result.error?.code).toBe("DOUYIN_COOKIE_EXPIRED");
  });

  it("recovers checks, previews, recording and danmaku through the authorized room page", async () => {
    const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => String(input).includes("/webcast/")
      ? new Response("")
      : new Response("<script>location.reload()</script>", { headers: { "content-type": "text/html" } }));
    const browserRoom = vi.fn(async () => ({
      status: 200,
      text: JSON.stringify(livePayload({ id_str: "8701" })),
    }));
    const adapter = new DouyinAdapter(fetcher, undefined, browserRoom);
    const room = "https://live.douyin.com/123456";
    const cookie = "sessionid=valid";
    expect(await adapter.checkLiveStatus(room, cookie)).toMatchObject({ status: "live", streamSessionId: "8701" });
    expect(browserRoom.mock.calls[0]).toEqual(["123456", cookie, false]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    await expect(adapter.getStreamUrl(room, "original", cookie)).resolves.toMatchObject({ format: "flv" });
    await expect(adapter.resolveRecordingSource(room, "original", cookie)).resolves.toMatchObject({ status: "live" });
    await expect(adapter.getDanmakuRoomId(room, cookie)).resolves.toBe("8701");
    expect(browserRoom.mock.calls[1]).toEqual(["123456", cookie, true]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await adapter.checkLiveStatus(room)).toMatchObject({ status: "restricted" });
    expect(browserRoom).toHaveBeenCalledTimes(4);
  });

  it.each([403, 8, 40199])("keeps a valid account authorized after live-site response %s", async (code) => {
    const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => String(input).startsWith("https://creator.douyin.com/")
      ? Response.json({ status_code: 0 })
      : code === 403
        ? new Response("", { status: 403 })
        : Response.json({ status_code: code, data: { message: "需要安全验证" } }));
    const adapter = new DouyinAdapter(fetcher);
    const result = await adapter.checkLiveStatus("https://live.douyin.com/123456", "sessionid=valid");
    expect(result).toMatchObject({ status: "error", error: { code: "NETWORK_UNAVAILABLE", retryable: true } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("maps unexpected structure without cookie signal to PLATFORM_CHANGED", async () => {
    // 结构异常但非凭证特征 → 仍判平台变动（真接口变更）。
    const a = new DouyinAdapter(
      mockFetcher(() => ({ status_code: 99999, foo: "bar" })),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=xxx",
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("PLATFORM_CHANGED");
  });

  it("maps 抖音 4001038 to a room-content-unavailable error, not PLATFORM_CHANGED", async () => {
    // 实测响应：{ status_code: 4001038, data: { prompts: '该内容暂时无法无法查看' } }。
    // 这是房间内容暂不可访问，不是 enter 接口字段变更。
    const a = new DouyinAdapter(
      mockFetcher(() => ({
        status_code: 4001038,
        data: { prompts: "该内容暂时无法无法查看" },
      })),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/228601310418",
      "sessionid=x",
    );
    expect(result.status).toBe("error");
    expect(result.error).toMatchObject({
      code: "ROOM_CONTENT_UNAVAILABLE",
      message: "直播间当前不可查看，请稍后重试",
      retryable: true,
    });
    await expect(
      a.getStreamUrl(
        "https://live.douyin.com/228601310418",
        "original",
        "sessionid=x",
      ),
    ).rejects.toMatchObject({
      code: "ROOM_CONTENT_UNAVAILABLE",
      message: "直播间当前不可查看，请稍后重试",
    });
  });

  it('把"没有房间条目"判成未开播，而不是接口变动（下播房间误报 PLATFORM_CHANGED 回归）', async () => {
    // 抖音对不在播的房间返回 status_code=0 但没有任何房间条目：以前会落到 PLATFORM_CHANGED，
    // 已下播的房间于是每个检测周期都报一次"平台接口有变动"（实测刷出 150+ 条告警）。
    const empty = new DouyinAdapter(
      mockFetcher(() => ({ status_code: 0, data: { data: [] } })),
    );
    const emptyResult = await empty.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(emptyResult.status).toBe("offline");
    expect(emptyResult.error).toBeUndefined();

    // data.data 直接缺失也是同一种情况。
    const missing = new DouyinAdapter(
      mockFetcher(() => ({ status_code: 0, data: {} })),
    );
    const missingResult = await missing.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=x",
    );
    expect(missingResult.status).toBe("offline");

    // 取流时同样不该说成接口变动。
    const stream = new DouyinAdapter(
      mockFetcher(() => ({ status_code: 0, data: { data: [] } })),
    );
    await expect(
      stream.getStreamUrl(
        "https://live.douyin.com/123456",
        "original",
        "sessionid=x",
      ),
    ).rejects.toMatchObject({
      code: "RECORDING_NOT_AVAILABLE",
    });
  });

  it('把下播实测形状 status_code=30003/"room has finished" 判成未开播，而不是接口变动', async () => {
    // 诊断包实测：房间下播后抖音返回 status_code=30003、无房间条目、提示 "room has finished"。
    // 以前只认 status_code=0 的未开播形状，于是这一段时间里误报"平台接口有变动"。
    const a = new DouyinAdapter(
      mockFetcher(() => ({
        status_code: 30003,
        data: { message: "room has finished" },
      })),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/440323816405",
      "sessionid=x",
    );
    expect(result.status).toBe("offline");
    expect(result.error).toBeUndefined();
    await expect(
      a.getStreamUrl(
        "https://live.douyin.com/440323816405",
        "original",
        "sessionid=x",
      ),
    ).rejects.toMatchObject({
      code: "RECORDING_NOT_AVAILABLE",
    });

    // 换了个状态码但仍是"直播已结束"文案时，也要按未开播处理。
    const byText = new DouyinAdapter(
      mockFetcher(() => ({
        status_code: 10000,
        data: { message: "room has finished" },
      })),
    );
    expect(
      (await byText.checkLiveStatus("https://live.douyin.com/1", "sessionid=x"))
        .status,
    ).toBe("offline");

    // 凭证类响应（8=需登录）即使没有房间条目也不能被"未开播"判定吞掉。
    const expired = new DouyinAdapter(
      mockFetcher(() => ({ status_code: 8, data: { message: "请先登录" } })),
    );
    expect(
      (
        await expired.checkLiveStatus(
          "https://live.douyin.com/1",
          "sessionid=x",
        )
      ).error?.code,
    ).toBe("DOUYIN_COOKIE_EXPIRED");
  });

  it("4003034「不在主播可见范围」判为内容不可用并给真话，不报接口变动（诊断包实测同房 20+ 连发）", async () => {
    const a = new DouyinAdapter(
      mockFetcher(() => ({
        status_code: 4003034,
        data: { message: "你不在主播设置的可见范围内，无法进入TA的直播间" },
      })),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/19849559464",
      "sessionid=x",
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("ROOM_CONTENT_UNAVAILABLE");
    expect(result.error?.message).toContain("可见范围");
    expect(result.error?.message).not.toContain("接口有变动");
  });

  it("10001 Service Unavailable 判为暂时繁忙可重试，不报接口变动（诊断包实测）", async () => {
    const a = new DouyinAdapter(
      mockFetcher(() => ({
        status_code: 10001,
        data: { message: "Service Unavailable" },
      })),
    );
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/150603357176",
      "sessionid=x",
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("PLATFORM_SERVER_ERROR");
    expect(result.error?.details).toMatchObject({ code: 10001, scope: "douyin-enter" });
    expect(result.error?.message).toContain("繁忙");
    expect(result.error?.message).not.toContain("接口有变动");
    expect(result.error?.retryable).toBe(true);
  });

  it.each([
    [10001, "Service Unavailable", "PLATFORM_SERVER_ERROR", true],
    [10001, "", "PLATFORM_SERVER_ERROR", true],
    [1777, "", "PLATFORM_SERVER_ERROR", true],
    [55555, "系统繁忙", "PLATFORM_SERVER_ERROR", true],
    [88888, "访问频繁", "NETWORK_UNAVAILABLE", true],
    [4003034, "你不在主播设置的可见范围内", "ROOM_CONTENT_UNAVAILABLE", true],
    [4003073, "进房失败", "ROOM_CONTENT_UNAVAILABLE", true],
    [4001038, "该内容暂时无法查看", "ROOM_CONTENT_UNAVAILABLE", true],
    [8, "请先登录", "DOUYIN_COOKIE_EXPIRED", false],
    [10011, "Request params error", "PLATFORM_CHANGED", false],
    [10003, "Request params error", "PLATFORM_CHANGED", true],
  ])("keeps body status %s consistent across checking, preview lookup and recording recovery", async (code, message, errorCode, retryable) => {
    const fetcher = vi.fn(mockFetcher(() => ({ status_code: code, data: { message } })));
    const adapter = new DouyinAdapter(fetcher);
    const checked = await adapter.checkLiveStatus("https://live.douyin.com/123456", "sessionid=x");
    expect(checked.error).toMatchObject({ code: errorCode, retryable });
    await expect(adapter.getStreamUrl("https://live.douyin.com/123456", "original", "sessionid=x"))
      .rejects.toMatchObject({ code: errorCode, retryable });
    const recovery = await adapter.resolveRecordingSource("https://live.douyin.com/123456", "original", "sessionid=x");
    expect(recovery).toMatchObject({
      status: errorCode === "DOUYIN_COOKIE_EXPIRED" ? "restricted" : "error",
      error: { code: errorCode, retryable },
    });
    // Each explicit live-site login rejection is checked against the account endpoint.
    expect(fetcher).toHaveBeenCalledTimes(code === 8 ? 6 : 3);
  });

  it("coalesces repeated business logs across all callers and resets only after a valid response", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let payload: unknown = { status_code: 4003034, data: { message: "不在主播设置的可见范围内" } };
    const fetcher = vi.fn(mockFetcher(() => payload));
    const adapter = new DouyinAdapter(fetcher);
    try {
      for (let i = 0; i < 20; i++) {
        expect((await adapter.checkLiveStatus("https://live.douyin.com/123456", "sessionid=x")).error?.code)
          .toBe("ROOM_CONTENT_UNAVAILABLE");
      }
      await expect(adapter.getStreamUrl("https://live.douyin.com/123456", "original", "sessionid=x"))
        .rejects.toMatchObject({ code: "ROOM_CONTENT_UNAVAILABLE" });
      expect(await adapter.resolveRecordingSource("https://live.douyin.com/123456", "original", "sessionid=x"))
        .toMatchObject({ status: "error", error: { code: "ROOM_CONTENT_UNAVAILABLE" } });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledTimes(22);
      payload = { status_code: 0, data: { data: [] } };
      expect((await adapter.checkLiveStatus("https://live.douyin.com/123456", "sessionid=x")).status).toBe("offline");
      expect(log).toHaveBeenCalledWith("[douyin-enter] room=123456 recovered suppressed=21");
      payload = { status_code: 4003034, data: { message: "不在主播设置的可见范围内" } };
      await adapter.checkLiveStatus("https://live.douyin.com/123456", "sessionid=x");
      expect(warn).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/webcast/room/web/enter"))).toHaveLength(24);
      expect(fetcher.mock.calls.filter(([url]) => String(url) === "https://live.douyin.com/123456")).toHaveLength(1);
    } finally { warn.mockRestore(); log.mockRestore(); }
  });

  it("maps 抖音 444（边缘节点掐断连接）to a retryable outage, never an authorization failure", async () => {
    // 444 会在有效登录态下偶发出现；不能让设置页显示“已登录”而监控页要求重新授权。
    const a = new DouyinAdapter(statusFetcher(444));
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=stale",
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("NETWORK_UNAVAILABLE");
    expect(result.error?.retryable).toBe(true);
    // 用户看不懂 HTTP 状态码：绝不能出现在给用户看的文案里（技术细节只留在 details）。
    expect(result.error?.message).not.toContain("444");
    expect(result.error?.details?.httpStatus).toBe(444);
  });

  it("抖音未授权（无 Cookie）时不发任何平台请求，直接报平台访问受限", async () => {
    // 匿名 enter 请求结果不可靠：可能返回看似正常的数据（房间被当成离线，卡片上看不到报错），
    // 也可能长时间不返回把房间留在「检测中」。未登录必须走确定性失败，提示去设置登录授权。
    let calls = 0;
    const a = new DouyinAdapter(async () => {
      calls += 1;
      return new Response("", { status: 444 }) as unknown as Response;
    });
    const result = await a.checkLiveStatus("https://live.douyin.com/123456");
    expect(calls).toBe(0);
    expect(result.status).toBe("restricted");
    expect(result.error?.code).toBe("PLATFORM_ACCESS_RESTRICTED");
    expect(result.error?.retryable).toBe(false);
    expect(result.error?.message).toBe("平台访问受限，请检查抖音授权");
  });

  it("getStreamUrl 未授权时同样拒绝匿名取流", async () => {
    let calls = 0;
    const a = new DouyinAdapter(async () => {
      calls += 1;
      return new Response(JSON.stringify(livePayload()), {
        status: 200,
      }) as unknown as Response;
    });
    await expect(
      a.getStreamUrl("https://live.douyin.com/123456", "original"),
    ).rejects.toMatchObject({
      code: "PLATFORM_ACCESS_RESTRICTED",
      retryable: false,
    });
    expect(calls).toBe(0);
  });

  it("retries once when the edge drops the request (444 then success)", async () => {
    // 偶发掐断要在重试后自愈，而不是把用户赶去重新登录。
    let calls = 0;
    const a = new DouyinAdapter(async () => {
      calls += 1;
      return calls === 1
        ? (new Response("", { status: 444 }) as unknown as Response)
        : (new Response(JSON.stringify(livePayload()), {
            status: 200,
          }) as unknown as Response);
    });
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=ok",
    );
    expect(result.status).toBe("live");
    expect(calls).toBe(2);
  });

  it("serializes concurrent enter requests from polling and recording recovery", async () => {
    let inFlight = 0;
    let peak = 0;
    const a = new DouyinAdapter(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Response(JSON.stringify(livePayload()), {
        status: 200,
      }) as unknown as Response;
    });

    const [first, second] = await Promise.all([
      a.checkLiveStatus("https://live.douyin.com/111", "sessionid=ok"),
      a.checkLiveStatus("https://live.douyin.com/222", "sessionid=ok"),
    ]);
    expect(first.status).toBe("live");
    expect(second.status).toBe("live");
    expect(peak).toBe(1);
  });

  it("用户取流插队到排队的后台检测之前（打开预览不被批量检测堵住）", async () => {
    // 回归：刷新时的批量检测会把 enter 请求排满队列，打开新预览的取流请求排在最后，
    // 前端就一直卡在“连接视频流”，直到整轮检测跑完。取流必须优先于排队中的检测。
    const order: string[] = [];
    let releaseFirst!: () => void;
    const a = new DouyinAdapter(async (url) => {
      const rid = /web_rid=([^&]+)/.exec(String(url))?.[1] ?? "?";
      order.push(rid);
      // 第一个请求卡住，制造“正在执行 + 后面排队”的场景。
      if (order.length === 1)
        await new Promise<void>((r) => (releaseFirst = r));
      return new Response(JSON.stringify(livePayload()), {
        status: 200,
      }) as unknown as Response;
    });

    const bg1 = a.checkLiveStatus(
      "https://live.douyin.com/100",
      "sessionid=ok",
    );
    const bg2 = a.checkLiveStatus(
      "https://live.douyin.com/200",
      "sessionid=ok",
    );
    const preview = a.getStreamUrl(
      "https://live.douyin.com/999",
      "original",
      "sessionid=ok",
    );

    releaseFirst();
    const [, , stream] = await Promise.all([bg1, bg2, preview]);
    expect(stream.url).toBe("https://pull.example.com/full.flv");
    expect(order).toEqual(["100", "999", "200"]);
  });

  it("never leaks other unexpected HTTP statuses into user-facing copy", async () => {
    const a = new DouyinAdapter(statusFetcher(451));
    const result = await a.checkLiveStatus(
      "https://live.douyin.com/123456",
      "sessionid=ok",
    );
    expect(result.error?.code).toBe("NETWORK_UNAVAILABLE");
    expect(result.error?.message).not.toContain("451");
    expect(result.error?.details?.httpStatus).toBe(451);
  });

  it("passes cookie through and uses web_rid param (douyin API P0 fix)", async () => {
    let sentCookie: string | undefined;
    let sentUrl = "";
    let hasTimeoutSignal = false;
    const a = new DouyinAdapter(async (url, init) => {
      sentUrl = String(url);
      sentCookie = (init?.headers as Record<string, string> | undefined)
        ?.Cookie;
      hasTimeoutSignal = init?.signal instanceof AbortSignal;
      return new Response(JSON.stringify(livePayload()), {
        status: 200,
      }) as unknown as Response;
    });
    await a.checkLiveStatus("https://live.douyin.com/123456", "sessionid=xxx");
    expect(sentCookie).toBe("sessionid=xxx");
    expect(hasTimeoutSignal).toBe(true);
    // P0：抖音接口须用 web_rid，room_id_str 会返回 status_code=10011。
    expect(sentUrl).toContain("web_rid=123456");
    expect(sentUrl).not.toContain("room_id_str");
  });

  it("把误判结构的 enter 响应摘要写进诊断日志，便于定位过渡期误报（不含响应体/地址）", async () => {
    const warns: string[] = [];
    const spy = vi
      .spyOn(console, "warn")
      .mockImplementation((line: unknown) => {
        warns.push(String(line));
      });
    try {
      // 开播/关播过渡期可能返回非 0 状态码却没有任何房间条目：当前会被判成 PLATFORM_CHANGED。
      // 这条日志把真实 status_code/形状留进诊断包，用于确认到底是哪种响应。
      const a = new DouyinAdapter(
        mockFetcher(() => ({
          status_code: 10003,
          data: { data: [], message: "Request params error" },
        })),
      );
      const result = await a.checkLiveStatus(
        "https://live.douyin.com/123456",
        "sessionid=secret-cookie",
      );
      expect(result.error?.code).toBe("PLATFORM_CHANGED");
    } finally {
      spy.mockRestore();
    }
    const line = warns.find((w) => w.includes("[douyin-enter]"));
    expect(line).toBeDefined();
    expect(line).toContain("status_code=10003");
    expect(line).toContain("entries=0");
    expect(line).not.toContain("secret-cookie");
    expect(line).not.toContain("https://");
  });

  it("正常的在播/未开播检测不写诊断日志，避免污染 backend.log", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const live = new DouyinAdapter(mockFetcher(() => livePayload()));
      await live.checkLiveStatus(
        "https://live.douyin.com/123456",
        "sessionid=x",
      );
      const offline = new DouyinAdapter(
        mockFetcher(() => ({ status_code: 0, data: { data: [] } })),
      );
      await offline.checkLiveStatus(
        "https://live.douyin.com/123456",
        "sessionid=x",
      );
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("头像与昵称同次页面抓取解析并 TTL 缓存（检测周期 0 额外请求），非 http 脏值拒绝", async () => {
    let pageHits = 0;
    const fetcher = (async (url: unknown) => {
      const u = String(url);
      if (u.includes("/webcast/room/web/enter")) {
        return new Response(JSON.stringify(livePayload({ user: {} })), {
          status: 200,
        });
      }
      pageHits += 1;
      return new Response(
        `<html><div data-anchor-info="{&quot;nickname&quot;:&quot;青泠&quot;,&quot;avatar&quot;:&quot;https://p3.douyinpic.com/a.jpg&quot;}">x</div></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as typeof fetch;
    const a = new DouyinAdapter(fetcher);
    const live = await a.checkLiveStatus(
      "https://live.douyin.com/667788",
      "sessionid=x",
    );
    expect(live.avatarUrl).toBe("https://p3.douyinpic.com/a.jpg");
    expect(pageHits).toBe(1);
    // TTL 缓存内第二次检测不再拉页面 = 0 额外请求实证
    const again = await a.checkLiveStatus(
      "https://live.douyin.com/667788",
      "sessionid=x",
    );
    expect(pageHits).toBe(1);
    expect(again.avatarUrl).toBe("https://p3.douyinpic.com/a.jpg");

    // 非 http 脏值（沿用验收 #2a 夹具 avatar:"x"）→ 拒绝为 null
    const dirty = await new DouyinAdapter(
      (async () =>
        new Response(
          `<html><div data-anchor-info="{&quot;nickname&quot;:&quot;乙&quot;,&quot;avatar&quot;:&quot;x&quot;}">y</div></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        )) as typeof fetch,
    ).fetchAnchorProfile("991122");
    expect(dirty.avatar).toBeNull();
  });

  it("nicknameHint（enter 接口昵称）时不拉页面：头像降级 null，绝不为头像多发请求", async () => {
    let pageHits = 0;
    const fetcher = (async () => {
      pageHits += 1;
      return new Response("<html></html>", { status: 200 });
    }) as typeof fetch;
    const a = new DouyinAdapter(fetcher);
    const p = await a.fetchAnchorProfile("13579", undefined, "有昵称");
    expect(p).toEqual({ name: "有昵称", avatar: null });
    expect(pageHits).toBe(0);
  });

  it("优先保存 SSR avatar_larger.url_list 的高清头像", async () => {
    const a = new DouyinAdapter(
      (async () =>
        new Response(
          `<html><div data-anchor-info="{&quot;nickname&quot;:&quot;主播&quot;,&quot;avatar&quot;:&quot;https://p3.douyinpic.com/img/tos/a~c5_100x100.jpeg&quot;}"></div><script>{"avatar_larger":{"url_list":["https://p9.douyinpic.com/img/tos/a~c5_1080x1080.jpeg"]}}</script></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        )) as typeof fetch,
    );
    await expect(a.fetchAnchorProfile("24680")).resolves.toEqual({
      name: "主播",
      avatar: "https://p9.douyinpic.com/img/tos/a~c5_1080x1080.jpeg",
    });
  });
});

describe('recording recovery source', () => {
  it('resolves live status and quality from one enter request', async () => {
    let calls = 0;
    const adapter = new DouyinAdapter(mockFetcher(() => { calls++; return livePayload(); }));
    const result = await adapter.resolveRecordingSource('https://live.douyin.com/123456', '720p', 'sessionid=x');
    expect(result.status).toBe('live');
    if (result.status === 'live') expect(result.stream.actualQuality).toBe('720p');
    expect(calls).toBe(1);
  });
  it('preserves authorization requirements without making an anonymous request', async () => {
    const fetcher = vi.fn(mockFetcher(() => livePayload()));
    const adapter = new DouyinAdapter(fetcher);
    expect((await adapter.resolveRecordingSource('https://live.douyin.com/123456', 'original')).status).toBe('restricted');
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('live cover metadata', () => {
  it('extracts cover.url_list without additional requests', async () => {
    const fetcher = vi.fn(mockFetcher(() => livePayload({
      cover: { url_list: ['bad', 'https://p3.douyinpic.com/cover.webp'] },
      user: { nickname: '主播', avatar_large: { url_list: ['https://p3.douyinpic.com/avatar.jpg'] } },
    })));
    expect((await new DouyinAdapter(fetcher).checkLiveStatus('https://live.douyin.com/123', 'sessionid=x')).liveCoverUrl).toBe('https://p3.douyinpic.com/cover.webp');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('omits missing cover data', async () => {
    const adapter = new DouyinAdapter(mockFetcher(() => livePayload()));
    expect((await adapter.checkLiveStatus('https://live.douyin.com/123', 'sessionid=x')).liveCoverUrl).toBeUndefined();
  });
});
