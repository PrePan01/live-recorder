// Read the live page's own response. The browser runs the site's normal
// navigation and network code inside the user's restored website session.
(() => {
  if (location.origin !== 'https://live.douyin.com' || !/^\/\d+$/.test(location.pathname)) return;
  const room = location.pathname.slice(1);
  const state = window.__lrDouyinPage = { response: null };

  const MAX_RESPONSE_BYTES = 1024 * 1024;

  state.snapshot = () => {
    const hasRecoverySource = text => (text.includes('backup_push_id') && /\\"backup\\"/.test(text)) ||
      (text.includes('main_push_id') && /\\"hls\\"/.test(text) && /\\"flv\\"/.test(text));
    const captured = state.response;
    if (captured) {
      const playback = Array.from(document.scripts)
          .map(script => script.text)
          .filter(text => text.includes('self.__pace_f.push') && hasRecoverySource(text))
          .map(text => '<script>' + text + '</script>').join('');
      if (!playback) return captured;
      const combined = JSON.stringify({ ...JSON.parse(captured), roomPageHtml: playback });
      return new TextEncoder().encode(combined).length <= MAX_RESPONSE_BYTES ? combined : captured;
    }
    if (document.readyState === 'loading') return null;
    const flight = Array.from(document.scripts)
      .map(script => script.text)
      .filter(text => text.includes('self.__pace_f.push'));
    const wrap = text => '<script>' + text + '</script>';
    const encoder = new TextEncoder();
    let html = flight.filter(text => text.includes('roomStore')).map(wrap).join('');
    let size = encoder.encode(html).length;
    if (!html || size > MAX_RESPONSE_BYTES) return null;
    for (const text of flight) {
      if (text.includes('roomStore') || !hasRecoverySource(text)) continue;
      const entry = wrap(text);
      const bytes = encoder.encode(entry).length;
      if (size + bytes > MAX_RESPONSE_BYTES) continue;
      html += entry;
      size += bytes;
    }
    return html;
  };

  function isRoomResponse(rawUrl) {
    try {
      const url = new URL(rawUrl, location.href);
      return url.origin === location.origin && /^\/webcast\/room\/web\/enter\/?$/.test(url.pathname) &&
        url.searchParams.get('web_rid') === room;
    } catch { return false; }
  }

  function save(data) {
    if (![0, 30003, 4001038, 4003034].includes(data?.status_code)) return;
    const entry = data.data?.data?.[0];
    if (data.status_code === 0 && entry?.status === 2 &&
        !Object.keys(entry.stream_url?.flv_pull_url ?? {}).length) return;
    // An offline response can identify the anchor even with no room entry.
    const user = data.data?.user;
    const profile = user && (!entry || entry.status === 4) ? {
      user: {
        nickname: user.nickname, avatar_larger: user.avatar_larger, avatar_large: user.avatar_large,
        avatar_medium: user.avatar_medium, avatar_thumb: user.avatar_thumb,
      },
    } : {};
    const text = JSON.stringify({
      status_code: data.status_code,
      data: data.status_code === 0
        ? { data: entry ? [entry] : [], ...profile }
        : { ...profile, message: String(data.data?.message ?? data.data?.prompts ?? '').slice(0, 512) },
    });
    if (new TextEncoder().encode(text).length <= MAX_RESPONSE_BYTES) state.response = text;
  }

  const fetch = window.fetch;
  window.fetch = function (...args) {
    const pending = fetch.apply(this, args);
    void pending.then(response => {
      if (response.ok && isRoomResponse(response.url)) return response.clone().json().then(save);
    }).catch(() => {});
    return pending;
  };

  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', () => {
      if (this.status !== 200 || !isRoomResponse(this.responseURL)) return;
      try {
        save(this.responseType === 'json' ? this.response : JSON.parse(this.responseText));
      } catch { /* the website may return a non-JSON response */ }
    }, { once: true });
    return send.apply(this, args);
  };

  document.addEventListener('play', event => {
    if (event.target instanceof HTMLMediaElement) event.target.muted = true;
  }, true);
})();
