import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

function element() {
  const classes = new Set();
  return {
    textContent: "", style: {}, children: [],
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
    appendChild(child) { this.children.push(child); },
    addEventListener() {},
  };
}
function inlineScript(path) {
  const html = readFileSync(new URL(path, import.meta.url), "utf8");
  return html.slice(html.lastIndexOf("<script>") + 8, html.lastIndexOf("</script>"));
}
function dom() {
  const elements = new Map();
  return {
    elements,
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
      createElement: element,
      addEventListener() {},
      querySelectorAll() { return []; },
    },
  };
}
function viewer(hash = "#Atlas") {
  const { document, elements } = dom();
  const handlers = new Map(), events = [], timers = new Map();
  let timerId = 0;
  const socket = {
    connected: true,
    on(event, cb) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(cb); },
    emit(...args) { events.push(args); },
  };
  const context = vm.createContext({
    window: { __pvSocket: socket, __pvViewer: { listen() {}, resetAll() {}, setVersion() {} }, addEventListener() {} },
    document, location: { hash }, fetch: () => new Promise(() => {}),
    setInterval() {}, requestAnimationFrame() {},
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    currentBotName: null, lastBotPos: null, lastBotYaw: 0, cameraMode: "follow",
    capturedControls: null, capturedCamera: null,
  });
  vm.runInContext(inlineScript("../src/stream/viewer-client.html"), context);
  return {
    context, socket, events, elements, timers,
    select: name => context.window.switchBot(name),
    fire: (event, ...args) => (handlers.get(event) || []).forEach(cb => cb(...args)),
  };
}
test("dashboard iframe load uses latest selected bot rather than initial selection", async () => {
  const { document } = dom(), messages = [], roster = [{name:"Atlas"}, {name:"Blade"}];
  const frame = document.getElementById("viewerFrame");
  frame.contentWindow = { postMessage: data => messages.push(data.botName) };
  const context = vm.createContext({
    document, location: { hostname: "localhost" },
    fetch: async (url) => ({ json: async () => url === "/api/roster" ? roster : {} }),
    io: () => ({ on() {} }), setInterval() {}, clearInterval() {},
  });
  vm.runInContext(inlineScript("../dashboard/index.html"), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(frame.src, "http://localhost:3000/#Atlas");
  context.selectBot(1);
  frame.onload();
  assert.deepEqual(messages, ["Blade", "Blade"]);
});
test("rapid selection keeps only the latest pending intent and clears stale status", () => {
  const v = viewer();
  v.select("Flora"); v.select("Blade");
  assert.deepEqual(v.events, [["switchBot", "Atlas"]]);
  v.fire("switchDone", "Atlas");
  assert.deepEqual(v.events, [["switchBot", "Atlas"], ["switchBot", "Blade"]]);
  v.fire("version", "1.21.4");
  assert.equal(v.elements.get("status-panel").style.display, "none");
  v.fire("botStatus", {name:"Atlas", action:"old"});
  assert.equal(v.elements.get("status-panel").style.display, "none");
  v.fire("switchDone", "Blade");
  assert.equal(v.context.currentBotName, "Blade");
  v.fire("botStatus", {name:"Blade", action:"new"});
  assert.equal(v.elements.get("status-panel").style.display, "block");
});
test("switch error drains latest target instead of retrying original startup target", () => {
  const v = viewer();
  v.select("Blade");
  v.fire("switchError", "Atlas unavailable");
  assert.deepEqual(v.events, [["switchBot", "Atlas"], ["switchBot", "Blade"]]);
  v.fire("switchDone", "Blade");
  assert.equal(v.context.currentBotName, "Blade");
});
test("disconnect forgets old acknowledgement and reconnect requests latest selected bot", () => {
  const v = viewer();
  v.fire("switchDone", "Atlas");
  v.fire("botStatus", {name:"Atlas", action:"old"});
  v.socket.connected = false;
  v.fire("disconnect");
  assert.equal(v.context.currentBotName, null);
  assert.equal(v.elements.get("status-panel").style.display, "none");
  v.select("Blade");
  assert.deepEqual(v.events, [["switchBot", "Atlas"]]);
  v.socket.connected = true;
  v.fire("connect");
  assert.deepEqual(v.events, [["switchBot", "Atlas"], ["switchBot", "Blade"]]);
  v.fire("switchDone", "Blade");
  assert.equal(v.context.currentBotName, "Blade");
});
test("reconnect to the same selected bot re-establishes server subscription", () => {
  const v = viewer();
  v.fire("switchDone", "Atlas");
  v.socket.connected = false;
  v.fire("disconnect");
  v.socket.connected = true;
  v.fire("connect");
  assert.deepEqual(v.events, [["switchBot", "Atlas"], ["switchBot", "Atlas"]]);
});
test("an unexpected acknowledgement cannot change selected bot or release pending request", () => {
  const v = viewer();
  v.select("Blade");
  v.fire("switchDone", "Flora");
  assert.equal(v.context.currentBotName, null);
  assert.deepEqual(v.events, [["switchBot", "Atlas"]]);
  v.fire("switchDone", "Atlas");
  v.fire("switchDone", "Blade");
  assert.equal(v.context.currentBotName, "Blade");
});
test("returning to the previous bot while another is pending is honored", () => {
  const v = viewer();
  v.fire("switchDone", "Atlas");
  v.select("Blade"); v.select("Atlas");
  v.fire("switchDone", "Blade");
  assert.deepEqual(v.events, [["switchBot", "Atlas"], ["switchBot", "Blade"], ["switchBot", "Atlas"]]);
  v.fire("switchDone", "Atlas");
  assert.equal(v.context.currentBotName, "Atlas");
});
test("startup retry does not override a manual selection and previous overlay timer cannot hide a new switch", () => {
  const v = viewer();
  v.fire("switchError", "Atlas unavailable");
  assert.equal(v.timers.size, 2);
  v.select("Blade");
  assert.equal(v.timers.size, 0);
  assert.deepEqual(v.events, [["switchBot", "Atlas"], ["switchBot", "Blade"]]);
  v.fire("switchDone", "Blade");
  assert.equal(v.timers.size, 1);
  v.select("Flora");
  assert.equal(v.timers.size, 0);
});
