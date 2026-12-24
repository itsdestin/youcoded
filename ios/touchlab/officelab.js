;(function () {
  // Reports the editor's own view of the selection, its menu and its typing box (the app's page cannot see in here).
  var events = [], wired = null, last = null;
  ['log', 'warn', 'error'].forEach(function (k) { var was = console[k]; console[k] = function () { if (k !== 'log') events.push(k + ' ' + [].join.call(arguments, ' ').slice(0, 200)); return was.apply(console, arguments); }; });
  window.addEventListener('error', function (e) { events.push('error ' + (e.message || (e.target && (e.target.src || e.target.href)))); }, true);
  window.addEventListener('unhandledrejection', function (e) { events.push('rejected ' + String(e.reason).slice(0, 200)); });
  function pages(w) { try { return { at: w.location.pathname, ready: w.document.readyState, api: !!w.Asc, scripts: w.document.scripts.length, inner: [].map.call(w.frames, pages) }; } catch (e) { return String(e); } }
  function find(w) { try { var a = (w.Asc && w.Asc.editor) || w.editor; if (a && a.asc_registerCallback) return { w: w, a: a }; for (var i = 0; i < w.frames.length; i++) { var r = find(w.frames[i]); if (r) return r; } } catch (e) { } return null; }
  function box(r) { return [r.left, r.top, r.right, r.bottom].map(Math.round); }
  setInterval(function () {
    var f = find(window), s = { events: events, last: last, inner: [innerWidth, innerHeight], drawn: !!window.__ycDrawn, pages: pages(window) };
    if (f) {
      var d = f.w.document, a = f.a;
      if (wired !== d) { wired = d; ['touchstart', 'touchend', 'touchcancel', 'contextmenu', 'focusin', 'focusout', 'copy', 'input', 'click'].forEach(function (n) {
        d.addEventListener(n, function (e) { var t = (e.changedTouches && e.changedTouches[0]) || e; events.push(Math.round(performance.now()) + ' ' + n + ' ' + ((e.target && e.target.id) || (e.target && e.target.tagName)) + ' ' + Math.round(t.clientX) + ',' + Math.round(t.clientY)); if (n === 'touchstart') last = [t.clientX, t.clientY]; if (events.length > 60) events.shift(); }, { capture: true, passive: true }); }); }
      var at = [0, 0]; for (var w = f.w; w !== window; w = w.parent) { var r = w.frameElement.getBoundingClientRect(); at[0] += r.left; at[1] += r.top; }
      s.at = at; s.focus = d.activeElement && (d.activeElement.id || d.activeElement.tagName); s.text = (function () { try { return a.asc_GetSelectedText() || ''; } catch (e) { return ''; } })().slice(0, 200);
      s.cell = !!a.wb; try { if (s.cell) { var c = a.asc_getCellInfo(); s.address = c.asc_getName(); } } catch (e) { }
      var bar = d.getElementById('yc-touch-bar'); s.menu = bar && box(bar.getBoundingClientRect());
      s.items = [].map.call(d.querySelectorAll('#yc-touch-bar button'), function (b) { return [b.textContent, box(b.getBoundingClientRect())]; });
      try { var m = a.WordControl && a.WordControl.MobileTouchManager, g = m && m.delegate, b = g.GetSelectionRectsBounds(), tr = g.GetSelectionTransform && g.GetSelectionTransform();
        var pt = function (x, y, p) { return tr ? g.ConvertCoordsToCursor(tr.TransformPointX(x, y), tr.TransformPointY(x, y), p) : g.ConvertCoordsToCursor(x, y, p); };
        var e2 = pt(b.End.X + b.End.W, b.End.Y + b.End.H, b.End.Page), s1 = pt(b.Start.X, b.Start.Y, b.Start.Page); s.end = [Math.round(e2.X), Math.round(e2.Y)]; s.start = [Math.round(s1.X), Math.round(s1.Y)]; } catch (e) { }
    }
    fetch('/__state', { method: 'POST', body: JSON.stringify(s) }).catch(function () { });
  }, 300);
})();
