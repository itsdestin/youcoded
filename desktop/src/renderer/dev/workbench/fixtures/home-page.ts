// The practice app's "Home" page: a made-up house behind a device connection, so Pages have a
// pinned example that works end to end. `createMapleHouse()` answers its requests from memory.
import type { PageFetchRequest, PageFetchResult } from '../../../../shared/pages-types';

export const HOME_PAGE_JSON = {
  name: 'Home',
  description: 'Lights, temperature and music in Maple House, a made-up home.',
  customIcon: { version: 1 as const, paths: ['M3 10 L12 3 L21 10', 'M5 9 L5 21 L10 21 L10 15 L14 15 L14 21 L19 21 L19 9'] },
  connections: [{
    id: 'hub', kind: 'device' as const, service: 'Maple House hub', address: 'maple-house.local:8123',
    access: 'full' as const, keyPage: '/profile',
    keyHelp: { steps: ['Press Open Maple House hub below and sign in.', 'Create a key named "YouCoded", then copy it and paste it here.'] },
  }],
};

const STYLE = `
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .yc-grid { align-items: start; }
  .yc-card h2 { margin-bottom: 8px; }
  .light { padding: 6px 0; }
  .light .yc-row, .music-keys { justify-content: space-between; }
  .light input { margin-top: 6px; }
  .temp { font-size: 40px; font-weight: 600; line-height: 1.1; }
  .dial { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .dial .yc-button { width: 40px; height: 40px; font-size: 20px; }
  .dial div { text-align: center; }
  .music-keys { justify-content: center; margin: 12px 0; }
`;

const SCRIPT = `
(function () {
  var box = document.getElementById('house');
  var url = window.youcoded.devices.hub + '/api/house';
  var house = null;

  function button(cls, key, label, extra) {
    return '<button class="' + cls + '" data-key="' + key + '" ' + (extra || '') + '>' + label + '</button>';
  }
  function slider(key, label, value, off) {
    return '<input type="range" class="yc-range" min="1" max="100" value="' + value + '" data-key="' + key + '" aria-label="' + label + '"' + (off ? ' disabled' : '') + '>';
  }
  function light(l) {
    return '<div class="light"><div class="yc-row"><span>' + l.name + ' <span class="yc-muted yc-small">' + (l.on ? l.level + '%' : 'Off') + '</span></span>' +
      button('yc-switch', 'light:' + l.id, '', 'role="switch" aria-checked="' + l.on + '" aria-label="' + l.name + '"') + '</div>' +
      slider('level:' + l.id, l.name + ' brightness', l.level, !l.on) + '</div>';
  }
  function room(r) {
    return '<section class="yc-card room"><h2>' + r.name + '</h2>' + r.lights.map(light).join('') + '</section>';
  }
  function climate(c) {
    var modes = ['Heat', 'Cool', 'Off'].map(function (m) { return button('yc-filter', 'mode:' + m, m, 'aria-pressed="' + (c.mode === m) + '"'); }).join('');
    return '<section class="yc-card"><h2>Thermostat</h2><div class="dial">' + button('yc-button', 'target:-1', '−', 'aria-label="Cooler"') +
      '<div><div class="temp">' + c.target + '°</div><div class="yc-muted yc-small">Now ' + c.now + '°</div></div>' +
      button('yc-button', 'target:1', '+', 'aria-label="Warmer"') + '</div><div class="yc-chips">' + modes + '</div></section>';
  }
  function music(m) {
    return '<section class="yc-card"><h2>Music</h2><div>' + m.song + '</div><div class="yc-muted yc-small">' + m.artist + ' · Kitchen speaker</div>' +
      '<div class="yc-row music-keys">' + button('yc-button', 'skip:-1', 'Back') + button('yc-button yc-button--primary', 'play:', m.playing ? 'Pause' : 'Play') +
      button('yc-button', 'skip:1', 'Next') + '</div>' + slider('volume:', 'Volume', m.volume) + '</section>';
  }
  function draw() {
    var held = document.activeElement && document.activeElement.getAttribute('data-key');
    box.innerHTML = '<header><h1>Maple House</h1><div class="yc-chips">' +
      house.scenes.map(function (s) { return button('yc-filter', 'scene:' + s, s); }).join('') +
      '</div></header><div class="yc-grid">' + house.rooms.map(room).join('') + climate(house.climate) + music(house.music) + '</div>';
    // Redrawing replaces the controls, so the keyboard is put back where it was.
    if (held) { var again = box.querySelector('[data-key="' + held + '"]'); if (again) again.focus(); }
  }
  function failed() {
    box.innerHTML = '<div class="yc-notice yc-notice--danger"><span class="yc-notice__text">Couldn’t reach Maple House.</span>' +
      '<div class="yc-notice__actions">' + button('yc-button', 'retry:', 'Try again') + '</div></div>';
  }
  function ask(change) {
    var options = change ? { method: 'POST', body: JSON.stringify(change) } : {};
    return window.youcoded.fetch(url, options).then(function (answer) {
      if (answer.status !== 200) return failed();
      house = JSON.parse(answer.body);
      draw();
    }, failed);
  }
  function send(key, value) {
    var at = key.indexOf(':');
    var what = key.slice(0, at);
    ask(what === 'retry' ? null : { what: what, id: key.slice(at + 1), value: value });
  }
  box.addEventListener('click', function (e) {
    var b = e.target.closest('button[data-key]:not(.yc-switch)');
    if (b) send(b.getAttribute('data-key'));
  });
  // Sliders and switches: from the keyboard the page kit fires only "change" for a switch, never a click.
  box.addEventListener('change', function (e) {
    var el = e.target;
    send(el.getAttribute('data-key'), Number(el.value));
  });
  window.youcoded.onRefresh(function () { ask(); });
  ask();
})();
`;

export const HOME_PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Home</title><style>${STYLE}</style></head>
<body><main class="yc-page" id="house"><div class="yc-loading">Loading your rooms…</div></main>
<script>${SCRIPT}</script></body></html>`;

interface Light { id: string; name: string; on: boolean; level: number }
const SONGS = [['Slow Morning', 'The Paper Lanterns'], ['Harbor Lights', 'June & the Tides'], ['Field Notes', 'Quiet Orchard']];

function newHouse() {
  const light = (id: string, name: string, on: boolean, level: number): Light => ({ id, name, on, level });
  return {
    scenes: ['Movie night', 'All off'],
    rooms: [
      { name: 'Front room', lights: [light('floor', 'Floor lamp', true, 70), light('shelf', 'Shelf lights', false, 40)] },
      { name: 'Kitchen', lights: [light('ceiling', 'Ceiling', true, 100), light('counter', 'Counter', true, 55)] },
      { name: 'Loft', lights: [light('reading', 'Reading lamp', false, 60)] },
    ],
    climate: { target: 70, now: 68, mode: 'Heat' },
    music: { song: SONGS[0][0], artist: SONGS[0][1], playing: true, volume: 35 },
  };
}

/** One pretend house per practice app: changes last until the tab is reloaded. */
export function createMapleHouse() {
  const house = newHouse();
  const lights = () => house.rooms.flatMap((r) => r.lights);
  let song = 0;
  function apply({ what, id, value }: { what: string; id: string; value?: number }) {
    const light = lights().find((l) => l.id === id);
    if (what === 'light' && light) light.on = !light.on;
    if (what === 'level' && light && value) light.level = value;
    if (what === 'target') house.climate.target += Number(id);
    if (what === 'mode') house.climate.mode = id;
    if (what === 'play') house.music.playing = !house.music.playing;
    if (what === 'volume' && value) house.music.volume = value;
    if (what === 'skip') {
      song = (song + Number(id) + SONGS.length) % SONGS.length;
      [house.music.song, house.music.artist] = SONGS[song];
    }
    if (what === 'scene') {
      for (const l of lights()) l.on = id === 'Movie night' && l.id === 'floor';
      if (id === 'Movie night') { lights()[0].level = 20; house.music.playing = false; }
    }
  }
  return (req: PageFetchRequest): PageFetchResult | null => {
    if (!req.url.endsWith('/api/house')) return null;
    if (req.method === 'POST') apply(JSON.parse(req.body ?? '{}'));
    return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(house) };
  };
}
