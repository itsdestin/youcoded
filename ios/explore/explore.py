#!/usr/bin/env python3
"""Hand-run exploration of the iPhone app in a simulator (driven by the "explore" job in ios-ci.yml).

WHY: the real iPhone is not always at the desk, and only a simulator on a Mac shows the app on a given iOS version
(26 vs 27). This drives OUR test copy (com.youcoded.app.dev, built with the cable tools, see ios/YouCoded/DevCable.swift)
the way scripts/ios-cable does over the USB cable: it leaves a request file in the app's Documents/Logs folder, which
on a simulator is reachable from the Mac, and reads the answer files back.

Usage: explore.py <app-path> <out-dir> <runtime-prefix> <device-type-name>
Then it reads plan files (see run_plan) until told to stop. Standard library only (the runner's python3).
"""
import json, os, random, shutil, subprocess, sys, time

BUNDLE = "com.youcoded.app.dev"
APP, OUT, RUNTIME, DEVTYPE = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
DEV = None   # the simulator being driven right now
DATA = None  # its app data folder

def sh(*a, check=True, timeout=300):
    r = subprocess.run(a, capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(a)} failed: {r.stderr.strip()[:400]}")
    return r.stdout.strip()

def log(*a): print("[explore]", *a, flush=True)

# ---- the page-side scripts -------------------------------------------------------------------------------------
# Every control a finger could hit right now: visible, on screen and not covered (same test as scripts/ios-cable/controls.js).
CONTROLS = """(()=>{const out=[];for(const e of document.querySelectorAll("button,[role=button],a,[role=tab],[role=menuitem],[role=switch],[role=option],input,select,textarea,summary")){const r=e.getBoundingClientRect();if(r.width<=0||r.height<=0||r.top>=innerHeight||r.bottom<=0||r.left>=innerWidth||r.right<=0)continue;const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);if(!(hit&&e.contains(hit)))continue;const l=(e.getAttribute("aria-label")||e.textContent||e.placeholder||e.title||"").trim().replace(/\\s+/g," ").slice(0,40);out.push((l||"<no label>")+(Math.min(r.width,r.height)<40?" ["+Math.round(r.width)+"x"+Math.round(r.height)+"]":""));}return out})()"""
# One line of facts about the screen: size, sideways overflow, open dialogs, the words on it, the controls.
STATE = """JSON.stringify((()=>{const vv=window.visualViewport;const c=%s;return {path:location.pathname+location.hash,iw:innerWidth,ih:innerHeight,vv:vv?[Math.round(vv.width),Math.round(vv.height),vv.scale]:null,docSW:document.documentElement.scrollWidth,bodySW:document.body?document.body.scrollWidth:0,scrollY:Math.round(scrollY),dialogs:document.querySelectorAll("[role=dialog],[aria-modal=true]").length,bodyChars:document.body?document.body.innerText.length:0,text:document.body?document.body.innerText.replace(/\\s+/g," ").slice(0,900):"",controls:c}})())""" % CONTROLS

def tap_js(label, mode="starts", nth=0, x=None, y=None):
    # WHY synthetic events in the order Safari sends them for a finger (pointerdown, touchstart, pointerup, touchend,
    # mousedown, mouseup, click) and sent to whatever is really on top at that point: a menu that closes on the
    # opening tap, or a control hidden under an invisible layer, then behaves as it does under a finger. NOT
    # reproduced: Safari's "first tap is a hover" rule, real scrolling, the on-screen keyboard.
    return """(()=>{const L=%s,M=%s,N=%d,PX=%s,PY=%s;
const lab=e=>(e.getAttribute("aria-label")||e.textContent||e.placeholder||e.title||"").trim().replace(/\\s+/g," ");
let el=null,x,y;
if(PX!==null){x=PX;y=PY;el=document.elementFromPoint(x,y);}
else{const all=[...document.querySelectorAll("button,[role=button],a,[role=tab],[role=menuitem],[role=switch],[role=option],[role=checkbox],input,select,summary,label,[onclick]")].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth&&getComputedStyle(e).visibility!=="hidden"});
const m=all.filter(e=>{const t=lab(e).toLowerCase();const q=L.toLowerCase();return M==="exact"?t===q:M==="contains"?t.includes(q):t.startsWith(q)});
if(!m.length)return "NOT FOUND: "+L;const t=m[Math.min(N,m.length-1)];t.scrollIntoView({block:"nearest"});const r=t.getBoundingClientRect();x=r.left+r.width/2;y=r.top+r.height/2;el=document.elementFromPoint(x,y);
if(!(el&&t.contains(el)))return "COVERED: "+lab(t).slice(0,40)+" is under <"+(el?el.tagName+" "+(el.className||"").toString().slice(0,60):"nothing")+">";}
if(!el)return "NOTHING AT POINT";
const mk=(T)=>{try{return new Touch({identifier:1,target:el,clientX:x,clientY:y})}catch(e){return null}};
const o={bubbles:true,cancelable:true,composed:true,view:window,clientX:x,clientY:y,screenX:x,screenY:y};
const P=(n)=>el.dispatchEvent(new PointerEvent(n,Object.assign({pointerId:1,pointerType:"touch",isPrimary:true},o)));
const T=(n,end)=>{const t=mk();if(!t||typeof TouchEvent==="undefined")return;el.dispatchEvent(new TouchEvent(n,Object.assign({touches:end?[]:[t],targetTouches:end?[]:[t],changedTouches:[t]},o)))};
const Mo=(n)=>el.dispatchEvent(new MouseEvent(n,Object.assign({button:0,detail:1},o)));
P("pointerdown");T("touchstart",false);setTimeout(()=>{P("pointerup");T("touchend",true);Mo("mousedown");
if(/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))el.focus();Mo("mouseup");Mo("click");},60);
return "tapped: "+(lab(el)||el.tagName).slice(0,50)+" at "+Math.round(x)+","+Math.round(y)})()""" % (
        json.dumps(label or ""), json.dumps(mode), nth, "null" if x is None else x, "null" if y is None else y)

# ---- talking to the app ----------------------------------------------------------------------------------------
def logs_dir(): return os.path.join(DATA, "Documents", "Logs")

def ask(req, timeout=60):
    """One request, as scripts/ios-cable/ask.sh does it. Returns (done-json or None, js result or None)."""
    rid = random.randint(1, 10**9)
    req = dict(req, id=rid)
    os.makedirs(logs_dir(), exist_ok=True)
    tmp = os.path.join(logs_dir(), "dev-request.tmp")
    with open(tmp, "w") as f: json.dump(req, f)
    os.replace(tmp, os.path.join(logs_dir(), "dev-request.json"))  # WHY a rename: the app must never read half a file
    end = time.time() + timeout
    while time.time() < end:
        time.sleep(0.7)
        try:
            d = json.load(open(os.path.join(logs_dir(), "dev-done.json")))
        except Exception:
            continue
        if d.get("id") == rid:
            res = None
            if d.get("js"):
                try: res = open(os.path.join(logs_dir(), "dev-result.txt")).read()
                except Exception: pass
            return d, res
    return None, None

def snap(name, outdir):
    """The state of the screen + a picture, saved as <name>.json / <name>.jpg."""
    d, res = ask({"js": STATE, "shot": True, "wait": 0.4})
    if d is None:
        open(os.path.join(outdir, name + ".json"), "w").write('{"error":"NO ANSWER: app not on screen or page frozen"}')
        log(name, "NO ANSWER")
        return None
    open(os.path.join(outdir, name + ".json"), "w").write(res or "")
    png = os.path.join(logs_dir(), "dev-screen.png")
    if os.path.exists(png):
        # WHY a smaller JPEG: pictures are pushed to a branch for reading, not archived; full PNGs are ~2 MB each.
        subprocess.run(["sips", "-Z", "1100", "-s", "format", "jpeg", "-s", "formatOptions", "60", png, "--out", os.path.join(outdir, name + ".jpg")], capture_output=True)
        os.remove(png)
    try: return json.loads(res)
    except Exception: return None

def wait_ready(minutes=6):
    """Until the page has drawn words (the same idea as LaunchTests): the app takes up to a minute to start Node."""
    end = time.time() + minutes * 60
    while time.time() < end:
        d, res = ask({"js": "document.readyState+'|'+(document.body?document.body.innerText.length:0)"}, timeout=8)
        if d and res and res.split("|")[-1].isdigit() and int(res.split("|")[-1]) > 20:
            return True
        time.sleep(3)
    return False

def refresh_data():
    global DATA
    DATA = sh("xcrun", "simctl", "get_app_container", DEV, BUNDLE, "data")

def launch(fresh=False):
    if fresh:
        sh("xcrun", "simctl", "uninstall", DEV, BUNDLE, check=False)
        sh("xcrun", "simctl", "install", DEV, APP)
    sh("xcrun", "simctl", "launch", DEV, BUNDLE)
    refresh_data()
    # WHY remove the old answer files: a stale dev-done.json from an earlier run must not look like an answer.
    for n in ("dev-done.json", "dev-request.json"):
        try: os.remove(os.path.join(logs_dir(), n))
        except OSError: pass

def new_device(devtype, runtime):
    global DEV
    types = sh("xcrun", "simctl", "list", "devicetypes", "-j")
    rts = sh("xcrun", "simctl", "list", "runtimes", "-j")
    t = [x for x in json.loads(types)["devicetypes"] if x["name"] == devtype or devtype.lower() in x["name"].lower()]
    t.sort(key=lambda x: (x["name"] != devtype, len(x["name"])))
    r = [x for x in json.loads(rts)["runtimes"] if x.get("isAvailable") and x["platform"] == "iOS" and x["version"].startswith(runtime)]
    r.sort(key=lambda x: [int(p) for p in x["version"].split(".") if p.isdigit()])
    if not t or not r:
        raise RuntimeError(f"no device type '{devtype}' or iOS '{runtime}' here")
    DEV = sh("xcrun", "simctl", "create", f"explore-{int(time.time())}", t[0]["identifier"], r[-1]["identifier"])
    log("device", t[0]["name"], "iOS", r[-1]["version"], DEV)
    sh("xcrun", "simctl", "boot", DEV)
    sh("xcrun", "simctl", "bootstatus", DEV, "-b", timeout=600)
    sh("xcrun", "simctl", "install", DEV, APP)
    return r[-1]["version"]

# ---- plans -----------------------------------------------------------------------------------------------------
def run_plan(plan, outdir):
    """A plan is {"id": "...", "steps": [...]}; each step is one of:
       {"shot": name}                          state + picture
       {"tap": "Label", "mode": "starts|contains|exact", "nth": 0, "shot": name}
       {"tapxy": [x, y], "shot": name}         a tap at a point (page pixels)
       {"js": "...", "shot": name}             run a script; the answer goes in the steps log
       {"type": "text", "into": "css selector"}
       {"sleep": seconds}   {"bg": true} (open Safari, come back)   {"relaunch": true}   {"fresh": true} (new install)
       {"ui": ["appearance","dark"]}           simctl ui (appearance / content_size)
       {"device": {"type": "iPhone SE", "runtime": "26"}}   switch to a new simulator with a fresh install
    """
    os.makedirs(outdir, exist_ok=True)
    steps_log = open(os.path.join(outdir, "steps.log"), "a")
    def note(*a):
        line = " ".join(str(x) for x in a); steps_log.write(line + "\n"); steps_log.flush(); log(line)
    n = 0
    for s in plan.get("steps", []):
        n += 1; label = f"{n:02d}"
        try:
            if "device" in s:
                v = new_device(s["device"].get("type", DEVTYPE), s["device"].get("runtime", RUNTIME)); launch()
                note(label, "device", s["device"], "iOS", v, "ready" if wait_ready() else "NEVER READY")
            elif s.get("fresh"):
                launch(fresh=True); note(label, "fresh install", "ready" if wait_ready() else "NEVER READY")
            elif s.get("relaunch"):
                sh("xcrun", "simctl", "terminate", DEV, BUNDLE, check=False); time.sleep(2); launch()
                note(label, "relaunch", "ready" if wait_ready() else "NEVER READY")
            elif s.get("bg"):
                sh("xcrun", "simctl", "launch", DEV, "com.apple.mobilesafari"); time.sleep(float(s.get("secs", 6)))
                sh("xcrun", "simctl", "launch", DEV, BUNDLE); time.sleep(3)
                note(label, "went to Safari and came back", "answers" if ask({"js": "1"}, timeout=40)[0] else "NO ANSWER after coming back")
            elif "ui" in s:
                sh("xcrun", "simctl", "ui", DEV, *s["ui"]); note(label, "ui", s["ui"]); time.sleep(2)
            elif "sleep" in s:
                time.sleep(float(s["sleep"])); note(label, "slept", s["sleep"])
            elif "type" in s:
                js = """(()=>{const e=document.querySelector(%s);if(!e)return "NO FIELD";e.focus();const p=e.tagName==="TEXTAREA"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(p,"value").set.call(e,%s);e.dispatchEvent(new Event("input",{bubbles:true}));return "typed into "+e.tagName+" font-size "+getComputedStyle(e).fontSize})()""" % (json.dumps(s["into"]), json.dumps(s["type"]))
                d, res = ask({"js": js, "wait": 0.5}); note(label, "type", res)
            elif "tap" in s or "tapxy" in s:
                js = tap_js(s.get("tap"), s.get("mode", "starts"), int(s.get("nth", 0)), *(s["tapxy"] if "tapxy" in s else (None, None)))
                d, res = ask({"js": js, "wait": float(s.get("wait", 1.2))}); note(label, "tap", s.get("tap") or s.get("tapxy"), "->", res if d else "NO ANSWER")
                time.sleep(float(s.get("settle", 1.0)))
            elif "js" in s:
                d, res = ask({"js": s["js"], "wait": float(s.get("wait", 0.8))}); note(label, "js ->", (res or "NO ANSWER")[:1500])
            if s.get("shot"):
                st = snap(f"{label}-{s['shot']}", outdir)
                if st: note(label, "shot", s["shot"], "| path", st.get("path"), "| dialogs", st["dialogs"], "| chars", st["bodyChars"], "| sideways", st["docSW"] > st["iw"] + 1, "| zoom", (st.get("vv") or [0, 0, 1])[2], "|", st["text"][:140])
            elif s.get("shot") is None and s.get("autoshot", True) and ("tap" in s or "tapxy" in s):
                pass
        except Exception as e:
            note(label, "STEP FAILED", s, repr(e)[:300])
    steps_log.close()
    # Always keep the app's own logs for this plan. WHY: page.log is the page's errors and warnings; backend log is Node's.
    try:
        ud = os.path.join(DATA, "Library", "Application Support")
        for root, _, files in os.walk(DATA):
            for f in files:
                if f == "page.log" or (f.startswith("backend") and f.endswith(".log")):
                    shutil.copy(os.path.join(root, f), os.path.join(outdir, f"app-{os.path.basename(root)}-{f}"))
    except Exception as e:
        log("log copy failed", e)

if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    sh("xcrun", "simctl", "list", "runtimes")
    v = new_device(DEVTYPE, RUNTIME); launch()
    t0 = time.time()
    ok = wait_ready()
    log("first start", "ready" if ok else "NEVER READY", f"after {int(time.time()-t0)}s on iOS {v}")
    open(os.path.join(OUT, "first-start.txt"), "w").write(f"iOS {v} ready={ok} seconds={int(time.time()-t0)}\n")
    # The plan files are read from a folder the workflow keeps up to date (see ios-ci.yml, the explore job).
    plans = sys.argv[5] if len(sys.argv) > 5 else None
    print("READY", flush=True)  # the workflow waits for this line, then feeds plans through plan files
    done = set()
    idle_end = time.time() + 90 * 60
    while time.time() < idle_end:
        sh("bash", os.path.join(os.path.dirname(__file__), "pull-plan.sh"), check=False)
        try: plan = json.load(open("/tmp/explore-plan.json"))
        except Exception: plan = None
        if plan and plan.get("id") not in done:
            done.add(plan["id"]); idle_end = time.time() + 90 * 60
            if plan.get("stop"): break
            log("running plan", plan["id"])
            run_plan(plan, os.path.join(OUT, plan["id"]))
            sh("bash", os.path.join(os.path.dirname(__file__), "push-results.sh"), plan["id"], check=False)
        else:
            time.sleep(20)
