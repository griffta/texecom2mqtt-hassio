// Tests for the zone tamper state and flags added by this fork, run against the
// bundle itself with a fake panel and a fake MQTT client (no network).
//   node --test test/
// T2M_BUNDLE=<path> runs the same tests against another bundle (e.g. upstream).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const bundlePath = process.env.T2M_BUNDLE
  ? path.resolve(process.env.T2M_BUNDLE)
  : fileURLToPath(new URL("../app/dist/texecom2mqtt.js", import.meta.url));

const loadBundle = () => {
  let src = readFileSync(bundlePath, "utf8");
  const main = src.indexOf("// src/index.ts\n(async () => {");
  assert.ok(main > 0, "entry point not found in bundle");
  src = `${src.slice(0, main)}\nmodule.exports = { Panel, MQTT, parseZoneEvent, init: init2 };\n`;
  const m = new Module(bundlePath);
  m.filename = bundlePath;
  m.paths = Module._nodeModulePaths(path.dirname(bundlePath));
  m._compile(src, bundlePath);
  return m.exports;
};

const { Panel, MQTT, parseZoneEvent, init } = loadBundle();

const SECURE = 0;
const ACTIVE = 1;
const TAMPER = 2;
const SHORT = 3;
const FAULT = 1 << 2;
const ALARMED = 1 << 4;
const MASKED = 1 << 7;

const NO_FLAGS = {
  fault: false,
  failed_test: false,
  alarmed: false,
  bypassed: false,
  auto_bypassed: false,
  masked: false,
};

const makeLog = () => {
  const lines = [];
  const at = (level) => (msg) => lines.push(`${level}: ${msg}`);
  return {
    lines,
    error: at("error"),
    warning: at("warning"),
    info: at("info"),
    panel: at("panel"),
    debug: at("debug"),
    trace: at("trace"),
  };
};

let ctx;

beforeEach(() => {
  const log = makeLog();
  const panel = new Panel(
    { texecom: { host: "127.0.0.1", port: 1 }, areas: [], zones: [], cache: false },
    log
  );
  panel.device = { zones: 48, model: "Premier Elite 48", serialNumber: "0", firmwareVersion: "0" };
  panel.zones = [
    panel.createZoneFromPanelZone({ number: 27, panelName: "Hall PIR", type: 3, areas: ["A"] }),
    panel.createZoneFromPanelZone({ number: 28, panelName: "Back Door", type: 3, areas: ["A"] }),
  ];
  panel.areas = [];
  panel.initComplete = true;
  const mqtt = new MQTT({ prefix: "texecom2mqtt", retain: true, qos: 0 }, panel, log);
  const published = [];
  mqtt.client = {
    publishAsync: async (topic, payload) => {
      published.push({ topic, payload: payload === "" ? "" : JSON.parse(payload) });
    },
    subscribeAsync: async () => {},
  };
  ctx = { panel, mqtt, log, published, zone: panel.zones[0] };
});

const zoneEvent = (number, bitmap) => parseZoneEvent(Buffer.from([number, bitmap]));
const zonePublishes = () => ctx.published.filter((p) => p.topic === "texecom2mqtt/zone/hall_pir");

test("tamper keeps status 0 and publishes state tamper", async () => {
  ctx.panel.handleZoneEvent(zoneEvent(27, TAMPER));
  await new Promise(setImmediate);
  const [p] = zonePublishes();
  assert.equal(p.payload.status, 0);
  assert.equal(p.payload.state, "tamper");
  assert.deepEqual(
    Object.fromEntries(Object.keys(NO_FLAGS).map((k) => [k, p.payload[k]])),
    NO_FLAGS
  );
  assert.ok(ctx.log.lines.includes("info: Hall PIR status changed to Tampered"));
});

test("short publishes state short with status 0; active publishes status 1", async () => {
  ctx.panel.handleZoneEvent(zoneEvent(27, SHORT));
  ctx.panel.handleZoneEvent(zoneEvent(27, ACTIVE));
  ctx.panel.handleZoneEvent(zoneEvent(27, SECURE));
  await new Promise(setImmediate);
  assert.deepEqual(
    zonePublishes().map((p) => [p.payload.status, p.payload.state]),
    [
      [0, "short"],
      [1, "active"],
      [0, "secure"],
    ]
  );
});

test("a flag-only change is published once and logged", async () => {
  ctx.panel.handleZoneEvent(zoneEvent(27, TAMPER));
  ctx.panel.handleZoneEvent(zoneEvent(27, TAMPER | ALARMED));
  ctx.panel.handleZoneEvent(zoneEvent(27, TAMPER | ALARMED));
  await new Promise(setImmediate);
  const pubs = zonePublishes();
  assert.equal(pubs.length, 2);
  assert.equal(pubs[1].payload.alarmed, true);
  assert.equal(pubs[1].payload.state, "tamper");
  assert.ok(ctx.log.lines.includes("info: Hall PIR flags: alarmed"));
  assert.equal(ctx.log.lines.filter((l) => l.includes("status changed")).length, 1);
});

test("an unchanged event publishes nothing (upstream behaviour)", async () => {
  ctx.zone.flags = { ...NO_FLAGS };
  ctx.panel.handleZoneEvent(zoneEvent(27, SECURE));
  await new Promise(setImmediate);
  assert.equal(zonePublishes().length, 0);
});

test("the full re-read on (re)connect picks up tamper and flags", async () => {
  // as the panel answers GetZoneState: one bitmap per zone, starting at zone 1
  const bitmaps = Buffer.alloc(48);
  bitmaps[26] = TAMPER | FAULT; // zone 27
  bitmaps[27] = SECURE | MASKED; // zone 28
  ctx.panel.initComplete = false; // command() would otherwise start the keepalive timer
  ctx.panel.texecom = { getZoneState: async () => bitmaps };
  await ctx.panel.updateZoneStates();
  await ctx.mqtt.handleData();
  const byTopic = Object.fromEntries(ctx.published.map((p) => [p.topic, p.payload]));
  const hall = byTopic["texecom2mqtt/zone/hall_pir"];
  const door = byTopic["texecom2mqtt/zone/back_door"];
  assert.equal(hall.state, "tamper");
  assert.equal(hall.status, 0);
  assert.equal(hall.fault, true);
  assert.equal(door.state, "secure");
  assert.equal(door.masked, true);
});

test("discovery adds a tamper sensor per zone and leaves the zone sensor unchanged", async () => {
  await init({ prefix: "homeassistant" }, ctx.mqtt, ctx.panel);
  const byTopic = Object.fromEntries(ctx.published.map((p) => [p.topic, p.payload]));
  const zoneCfg = byTopic["homeassistant/binary_sensor/texecom2mqtt/hall_pir/config"];
  const tamperCfg = byTopic["homeassistant/binary_sensor/texecom2mqtt/hall_pir_tamper/config"];
  assert.deepEqual(
    {
      name: zoneCfg.name,
      value_template: zoneCfg.value_template,
      unique_id: zoneCfg.unique_id,
      device_class: zoneCfg.device_class,
    },
    {
      name: "Hall PIR",
      value_template: "{{ value_json.status }}",
      unique_id: "texecom2mqtt.zone.hall_pir",
      device_class: "motion",
    }
  );
  assert.equal(tamperCfg.name, "Hall PIR tamper");
  assert.equal(tamperCfg.unique_id, "texecom2mqtt.zone_tamper.hall_pir");
  assert.equal(tamperCfg.device_class, "tamper");
  assert.equal(tamperCfg.entity_category, "diagnostic");
  assert.equal(tamperCfg.state_topic, "texecom2mqtt/zone/hall_pir");
  assert.equal(tamperCfg.availability_topic, "texecom2mqtt/status");
  assert.deepEqual(tamperCfg.device, zoneCfg.device);
  // Home Assistant discards an attribute named "state"
  assert.match(tamperCfg.json_attributes_template, /'zone_state': value_json\.get\('state'\)/);
  assert.doesNotMatch(tamperCfg.json_attributes_template, /'state':/);
});

test("discovery removes configs of deleted zones, including their tamper sensors", async () => {
  const base = "homeassistant/binary_sensor/texecom2mqtt";
  ctx.mqtt.activeTopics = [
    `${base}/garage/config`,
    `${base}/garage_tamper/config`,
    `${base}/hall_pir/config`,
    `${base}/hall_pir_tamper/config`,
  ];
  await init({ prefix: "homeassistant" }, ctx.mqtt, ctx.panel);
  const deleted = ctx.published.filter((p) => p.payload === "").map((p) => p.topic).sort();
  assert.deepEqual(deleted, [`${base}/garage/config`, `${base}/garage_tamper/config`]);
});
