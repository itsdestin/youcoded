// Press-and-hold in the phone's editor. The pages are drawn on a canvas, so the phone has no
// text to select there; this drives the editor's own selection and offers Cut, Copy and Paste in place of its desktop menu.
export const PHONE_TOUCH_SCRIPT = `(function(){
  /* The theme the app sends the editor (office-theme.ts). */
  var look=null; window.addEventListener('message',function(e){ if(e.source===window.parent&&e.data&&e.data.type==='yc:office-theme') look=e.data.theme; });
  var HOLD=450, SLOP=10, CANVAS=/^(id_viewer_overlay|id_target_cursor|ws-canvas-graphic-overlay)$/;
  function find(w){ try { var a=(w.Asc&&w.Asc.editor)||w.editor; if(a&&a.asc_registerCallback) return {w:w,a:a}; for(var i=0;i<w.frames.length;i++){var r=find(w.frames[i]); if(r) return r;} } catch(e){} return null; }
  function manager(a){ return (a.WordControl&&a.WordControl.MobileTouchManager)||(a.wb&&a.wb.MobileTouchManager)||null; }
  function install(w,a,m){
    var d=w.document, bar=null, timer=null, later=null, held=false, start=null, last=null, picking=false, kept=null;
    var cell=!!a.wb, clip=function(){ return w.AscCommon.g_clipboardBase; };
    /* The editor's own version right-clicks after a long press; true also stops its tap when the finger lifts. */
    m.checkDesktopModeContextMenuEnd=function(){ return held; };
    /* The editor puts the keyboard away as a finger lifts. After a hold in a document or slide it would rise and drop at once;
       in a sheet it would drop at every tap on the next cell, so there a keyboard already up stays up. */
    var typing=w.AscCommon.g_inputContext, away=typing.preventVirtualKeyboard;
    if(away) typing.preventVirtualKeyboard=function(){ if(cell?!window.__ycKeyboard:!(held||picking)) return away.apply(this,arguments); };
    /* After every autosave the editor takes the caret back, which raises the keyboard over the app's own panel or after the
       person closed it. With no keyboard up and no touch, key or request just before, it takes the caret read-only, which
       raises none. It must still take it: a tap on a page raises the keyboard only when the box already has the caret. */
    var area=typing.HtmlArea, used=0;
    /* Android only: an iPhone raises no keyboard without a touch, and going read-only there stops the page redrawing. */
    if(area&&w.AscCommon.AscBrowser.isAndroid&&/[?&]phone=1/.test(location.search)){ var take=area.focus;
      ['touchstart','touchend','keydown'].forEach(function(k){ d.addEventListener(k,function(){ used=Date.now(); },{capture:true,passive:true}); });
      area.focus=function(){ var quiet=!area.readOnly&&!window.__ycKeyboard&&Date.now()-Math.max(used,window.__ycFocusAsked||0)>1500;
        if(quiet) area.readOnly=true; take.apply(area,arguments); if(quiet) setTimeout(function(){ area.readOnly=false; },1); }; }
    function text(){ try{ return (a.asc_GetSelectedText&&a.asc_GetSelectedText())||''; }catch(e){ return ''; } }
    function hide(){ if(later){clearTimeout(later);later=null;} if(bar){bar.remove();bar=null;} }
    /* Text documents can say whether a point is on the picked words; elsewhere, picked words count as under the finger. */
    function onPicked(t){ if(!text()) return false; try{ var at=a.WordControl.m_oDrawingDocument.ConvertCoordsFromCursor2(t.clientX,t.clientY);
      return a.WordControl.m_oLogicDocument.CheckPosInSelection(at.X,at.Y,at.Page); }catch(e){ return true; } }
    /* The app crops this frame from another origin, so the window's size overstates what is on screen.
       An intersection observer is the one thing that sees through that. */
    function seen(then){ var probe=d.createElement('div'); probe.style.cssText='position:fixed;inset:0;pointer-events:none'; d.body.appendChild(probe);
      new w.IntersectionObserver(function(e,o){ o.disconnect(); probe.remove(); var v=e[0].intersectionRect;
        then(v.width&&v.height?v:{left:0,top:0,right:w.innerWidth,bottom:w.innerHeight,height:w.innerHeight}); }).observe(probe); }
    function mouse(t,times,right){ var g=w.AscCommon, md=m.delegate;
      if(right) g.global_mouseEvent.ButtonOverride=g.g_mouse_button_right;
      for(var i=0;i<times;i++){ md.Drawing_OnMouseDown(t); md.Drawing_OnMouseUp(t); }
      if(right) g.global_mouseEvent.ButtonOverride=-1; }
    /* Plain http gives a page no way to read the phone's clipboard, so what is copied here is also kept here. */
    function remember(e){ var cd=e.clipboardData; if(!cd) return; var set=cd.setData.bind(cd), got=[], F=w.AscCommon.c_oAscClipboardDataFormat;
      cd.setData=function(type,data){ var f=type==='text/plain'?F.Text:type==='text/x-custom'?F.Internal:0; if(f){ got.push({type:f,data:data}); kept=got; } return set(type,data); }; }
    w.addEventListener('copy',remember,true); w.addEventListener('cut',remember,true);
    function paste(){ var c=clip(), F=w.AscCommon.c_oAscClipboardDataFormat, got={};
      (kept||c.LastCopyBinary||[]).forEach(function(i){ got[i.type]=i.data; });
      if(got[F.Internal]!=null) a.asc_PasteData(F.Internal,got[F.Internal],null,got[F.Text]);
      else if(got[F.Text]!=null) a.asc_PasteData(F.Text,got[F.Text]); else c.Button_Paste(); }
    /* The editor's full menu, for everything else it holds (rows, comments, links). It opens at the finger and never
       flips, so it is pushed back inside the screen. */
    function more(t){ mouse(t,1,true); setTimeout(function(){ seen(function(v){
      [].forEach.call(d.querySelectorAll('.dropdown-menu'),function(el){ var r=el.getBoundingClientRect(); if(!r.width||!el.parentElement) return;
        var dx=Math.max(v.left+8-r.left,Math.min(0,v.right-8-r.right)), dy=Math.max(v.top+8-r.top,Math.min(0,v.bottom-8-r.bottom));
        if(dx||dy) el.style.translate=dx+'px '+dy+'px';
        if(r.height>v.height-16){ el.style.maxHeight=(v.height-16)+'px'; el.style.overflowY='auto'; } }); }); },120); }
    /* The app's own menu (context-menu/ContextMenu.tsx), drawn here because a page may only copy during a press on itself. */
    var ICON={Cut:'<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M20 4 8.5 15.5M14.5 14.5 20 20M8 8l4 4"/>',
      Copy:'<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
      Paste:'<rect x="8" y="4" width="8" height="4" rx="1"/><path d="M16 6h2a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2"/>',
      'Select all':'<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
      More:'<path d="M5 12h.01M12 12h.01M19 12h.01"/>'};
    function tok(n,or){ return (look&&look.tokens&&look.tokens[n])||or; }
    /* The picked words or cells on screen: where they start and end. */
    function ends(x,y){ try{ var g=m.delegate, b=g.GetSelectionRectsBounds(), s=b.Start, e=b.End;
        /* Words in a slide's box or a shape are measured from that box. */
        var tr=g.GetSelectionTransform&&g.GetSelectionTransform();
        var pt=function(px,py,page){ return tr?g.ConvertCoordsToCursor(tr.TransformPointX(px,py),tr.TransformPointY(px,py),page):g.ConvertCoordsToCursor(px,py,page); };
        var s1=pt(s.X,s.Y,s.Page), s2=pt(s.X,s.Y+s.H,s.Page), e1=pt(e.X+e.W,e.Y,e.Page), e2=pt(e.X+e.W,e.Y+e.H,e.Page);
        if(isFinite(s1.X+s1.Y+s2.Y+e1.X+e1.Y+e2.Y)) return {s:{x:s1.X,top:s1.Y,bottom:s2.Y},e:{x:e1.X,top:e1.Y,bottom:e2.Y}}; }catch(q){}
      return {s:{x:x,top:y,bottom:y},e:{x:x,top:y,bottom:y}}; }
    function over(a,b){ return Math.max(0,Math.min(a.r,b.r)-Math.max(a.l,b.l))*Math.max(0,Math.min(a.b,b.b)-Math.max(a.t,b.t)); }
    /* Same placing as the app's place-menu.ts: centred over the words, else under them, never on a drag marker. */
    function place(x,y,width,height,v){
      var p=ends(x,y), one=cell||p.e.top<p.s.bottom, minL=v.left+8, minT=v.top+8, maxL=v.right-8-width, maxT=Math.max(minT,v.bottom-8-height);
      /* Several lines give only their two ends, so those centre on the page. */
      var from=one?Math.max(v.left,p.s.x):v.left, to=one?Math.min(v.right,p.e.x):v.right;
      var middle=Math.max(minL,Math.min(maxL,(from+to-width)/2)), above=p.s.top-26-height, below=p.e.bottom+30;
      if(above>=minT) return {left:middle,top:Math.min(above,maxT)};
      if(below<=maxT) return {left:middle,top:Math.max(below,minT)};
      var words={l:from,r:to,t:p.s.top,b:p.e.bottom};
      var marks=[{l:p.s.x-24,r:p.s.x+24,t:p.s.top-26,b:p.s.bottom},{l:p.e.x-24,r:p.e.x+24,t:p.e.top,b:p.e.bottom+30}];
      var best={left:middle,top:minT}, least=Infinity;
      [minT,maxT,(minT+maxT)/2].forEach(function(t){
        [middle,maxL,minL].forEach(function(l){ var box={l:l,r:l+width,t:t,b:t+height}, h=over(box,words)+(over(box,marks[0])+over(box,marks[1]))*1000;
          if(h<least){ least=h; best={left:l,top:t}; } }); });
      return best; }
    /* The clicks this script makes read as a mouse, which switches the editor's drag markers off until a touch paints again. */
    function marks(){ if(cell) return; try{ m.desktopTouchState=true; a.WordControl.OnUpdateOverlay(); }catch(q){} }
    function show(x,y){ hide();
      marks();
      var selected=cell||!!text(), at={identifier:0,target:last&&last.target,pageX:x,pageY:y,clientX:x,clientY:y};
      var items=[];
      if(selected) items.push(['Cut',function(){ clip().Button_Cut(); }],['Copy',function(){ clip().Button_Copy(); }]);
      if(w.isSecureContext||kept) items.push(['Paste',paste]);
      if(items.length) items.push(null);
      if(a.asc_EditSelectAll) items.push(['Select all',function(){ a.asc_EditSelectAll(); setTimeout(function(){ show(x,y); },50); }]);
      items.push(['More',function(){ more(at); }]);
      bar=d.createElement('div'); bar.id='yc-touch-bar'; bar.setAttribute('role','menu');
      var glass=look&&look.wallpaper, panel=tok('panel','#fff');
      bar.style.cssText='position:fixed;z-index:100000;box-sizing:border-box;min-width:200px;padding:4px;visibility:hidden;-webkit-user-select:none;user-select:none'
        +';border-radius:'+tok('radius-lg','14px')+';border:1px solid '+tok('edge','#ccc')+';box-shadow:0 8px 32px rgba(0,0,0,.2)'
        +';background:'+(glass?'color-mix(in srgb,'+panel+' '+(look.panelsOpacity*100)+'%,transparent)':panel)+(glass&&look.panelsBlur?';backdrop-filter:blur('+look.panelsBlur+'px) saturate(1.2)':'');
      items.forEach(function(it){
        if(!it){ var line=d.createElement('div'); line.setAttribute('role','separator'); line.style.cssText='height:1px;margin:4px 6px;background:'+tok('edge-dim','#ddd'); bar.appendChild(line); return; }
        var b=d.createElement('button'); b.type='button'; b.setAttribute('role','menuitem');
        b.innerHTML='<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="'+tok('fg-muted','#666')+'" stroke-width="'+(it[0]==='More'?3:2)+'" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+ICON[it[0]]+'</svg>';
        b.appendChild(d.createTextNode(it[0]));
        b.style.cssText='display:flex;width:100%;align-items:center;gap:10px;border:0;background:none;text-align:left;padding:8px 10px;border-radius:'+tok('radius-md','10px')+';color:'+tok('fg-2','#222')+';font:400 11px/16.5px '+tok('font-sans','system-ui,sans-serif');
        b.addEventListener('mousedown',function(e){ e.preventDefault(); });
        b.addEventListener('click',function(e){ e.preventDefault(); hide(); try{ it[1](); }catch(x){ console.warn('[yc-phone] '+it[0]+' failed: '+x); } });
        bar.appendChild(b); });
      d.body.appendChild(bar);
      var el=bar;
      seen(function(v){ var r=el.getBoundingClientRect(), at=place(x,y,r.width,r.height,v);
        el.style.left=at.left+'px'; el.style.top=at.top+'px'; el.style.visibility=''; }); }
    function stop(){ if(timer){clearTimeout(timer);timer=null;} }
    d.addEventListener('touchstart',function(e){ if(bar&&bar.contains(e.target)) return; stop(); hide(); held=false; picking=false; start=null;
      if(e.touches.length!==1||!CANVAS.test(e.target.id)) return;
      var t=e.changedTouches[0]; start=last={identifier:t.identifier,target:t.target,pageX:t.pageX,pageY:t.pageY,clientX:t.clientX,clientY:t.clientY};
      var had=onPicked(start);
      timer=setTimeout(function(){ timer=null;
        /* A finger resting on a selection handle is about to drag it. */
        if(m.Mode===w.AscCommon.MobileTouchMode.Select) return;
        held=true;
        /* One click picks a cell (two would start typing in it); two pick the word, unless words are already picked. */
        try{ if(cell) mouse(start,1); else if(!had){ mouse(start,2); } }catch(x){ console.warn('[yc-phone] hold failed: '+x); }
        later=setTimeout(function(){ later=null; show(start.clientX,start.clientY); },80); },HOLD);
    },{capture:true,passive:true});
    d.addEventListener('touchmove',function(e){ if(!start) return; var t=e.touches[0]; if(!t) return;
      last.clientX=t.clientX; last.clientY=t.clientY;
      if(m.Mode===w.AscCommon.MobileTouchMode.Select) picking=true;
      if(Math.abs(t.clientX-start.clientX)>SLOP||Math.abs(t.clientY-start.clientY)>SLOP) stop(); },{capture:true,passive:true});
    d.addEventListener('touchcancel',function(){ stop(); start=null; },{capture:true,passive:true});
    /* A double tap or a dragged handle leaves words or cells picked: offer the bar for those too. */
    d.addEventListener('touchend',function(){ stop(); if(held) setTimeout(marks,60); if(!start||held) return; var from=start; start=null;
      later=setTimeout(function(){ later=null; if(!text()&&!(cell&&picking)) return; show(last.clientX||from.clientX,last.clientY||from.clientY); },350); },{capture:true,passive:true});
    /* The keyboard rising over a fresh selection would hide it and leave the bar where the words used to be. */
    var again=null;
    w.addEventListener('resize',function(){ if(!bar) return; clearTimeout(again); again=setTimeout(function(){ if(!bar) return;
      try{ if(!cell&&text()){ var s=m.delegate.GetSelectionRectsBounds().Start; a.WordControl.ScrollToPosition(s.X,s.Y,s.Page,s.H); } }catch(x){}
      setTimeout(function(){ if(bar) show(last.clientX,last.clientY); },80); },250); });
    d.addEventListener('keydown',hide,true);
    d.addEventListener('contextmenu',function(e){ if(e.pointerType!=='mouse') e.preventDefault(); },true);
  }
  var done=null;
  setInterval(function(){ var f=find(window); if(!f||done===f.a) return; var m=manager(f.a); if(!m||!f.w.AscCommon||!f.w.AscCommon.g_clipboardBase||!f.w.AscCommon.g_inputContext) return; done=f.a; install(f.w,f.a,m); },400);
})();`;
