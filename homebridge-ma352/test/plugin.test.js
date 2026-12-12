const test = require("node:test");
const assert = require("node:assert/strict");

const pluginModule = require("../index.js");
const { MA352Platform } = pluginModule;

function createPlatform() {
  const infoCalls = [];
  const warnCalls = [];
  const log = {
    info(message) {
      infoCalls.push(message);
    },
    warn(message) {
      warnCalls.push(message);
    },
    debug() {},
  };
  const platform = new MA352Platform(log, {}, null);
  platform.updateAccessoriesFromCache = () => {};
  platform.sleep = async () => {};
  platform.infoCalls = infoCalls;
  platform.warnCalls = warnCalls;
  return platform;
}

test("stale volume reads cannot undo a write, but later corrections apply", async () => {
  const p = createPlatform();
  p.safePost = async () => true;
  p.refreshStateSoon = () => {};
  p.request = async () => ({ json: async () => ({ volume: 21, power: true }) });
  const oldRead = p.refreshState();
  await p.setDeviceVolume(44);
  await oldRead;
  assert.equal(p.lastKnown.power, true);
  assert.equal(p.lastKnown.volume, 22);
  await p.refreshState();
  assert.equal(p.lastKnown.volume, 22);
  p.volumeSettleUntil = 0;
  await p.refreshState();
  assert.equal(p.lastKnown.volume, 21);
});

test("report one reminder, recovery attempt and state sync per outage", async () => {
  const p = createPlatform();
  p.noteBridgeUnavailable("timeout");
  p.outageStartedSeconds -= 310;
  p.noteBridgeUnavailable("timeout");
  p.noteBridgeUnavailable("timeout");
  assert.equal(p.warnCalls.length, 2);
  p.noteBridgeAvailable("bridge");
  p.request = async () => ({ json: async () => ({
    power: true, volume: 10, mute: false,
    network_recovery: { attempted_at: p.outageStartedSeconds + 100 },
  }) });
  await p.refreshState();
  await p.refreshState();
  assert.equal(p.infoCalls.length, 3);
  assert.match(p.infoCalls[0], /after 0h 5m/);
  assert.match(p.infoCalls[1], /reconnect attempt/);
  assert.match(p.infoCalls[2], /synchronized/);
});

test("applyStateSnapshot updates cached values from /state", () => {
  const platform = createPlatform();

  platform.applyStateSnapshot({
    power: true,
    mute: true,
    volume: 23,
    input: 6,
  });

  assert.equal(platform.lastKnown.power, true);
  assert.equal(platform.lastKnown.mute, true);
  assert.equal(platform.lastKnown.volume, 23);
  assert.equal(platform.lastKnown.input, 6);
});

test("refreshState deduplicates in-flight /state requests", async () => {
  const platform = createPlatform();
  let requestCount = 0;
  let releaseRequest;
  const waitForRequest = new Promise((resolve) => {
    releaseRequest = resolve;
  });

  platform.request = async () => {
    requestCount += 1;
    await waitForRequest;
    return {
      async json() {
        return { power: true, mute: false, volume: 11, input: 3 };
      },
    };
  };

  const first = platform.refreshState();
  const second = platform.refreshState();

  releaseRequest();
  await Promise.all([first, second]);
  assert.equal(requestCount, 1);
  assert.equal(platform.lastKnown.power, true);
  assert.equal(platform.lastKnown.volume, 11);
});

test("cached getters return immediately and trigger a refresh", () => {
  const platform = createPlatform();
  let refreshCalls = 0;
  platform.lastKnown = { power: true, mute: false, volume: 17, input: 4 };
  platform.refreshStateSoon = () => {
    refreshCalls += 1;
  };

  assert.equal(platform.getCachedPower(), true);
  assert.equal(platform.getCachedMute(), false);
  assert.equal(platform.getCachedVolume(), 17);
  assert.equal(platform.getCachedInput(), 4);
  assert.equal(refreshCalls, 4);
});

test("applyStateSnapshot logs change-only state transitions after first snapshot", () => {
  const infoCalls = [];
  const platform = new MA352Platform(
    {
      info(message) {
        infoCalls.push(message);
      },
      warn() {},
      debug() {},
    },
    {},
    null,
  );
  platform.updateAccessoriesFromCache = () => {};

  platform.applyStateSnapshot({
    power: false,
    mute: false,
    volume: 10,
    input: 1,
  });

  assert.deepEqual(infoCalls, []);

  platform.applyStateSnapshot({
    power: true,
    mute: true,
    volume: 15,
    input: 6,
  });

  assert.deepEqual(infoCalls, [
    "Power changed: off -> on",
    "Mute changed: false -> true",
    "Volume changed: 10 -> 15",
    "Input changed: 1 (MC) -> 6 (AUX)",
  ]);
});

test("setDeviceVolume maps HomeKit 0-100 to the device 0-50 range and posts it", async () => {
  const platform = createPlatform();
  const posted = [];
  platform.safePost = async (path) => {
    posted.push(path);
  };
  platform.refreshStateSoon = () => {};

  await platform.setDeviceVolume(100);
  assert.equal(platform.lastKnown.volume, 50);

  await platform.setDeviceVolume(50);
  assert.equal(platform.lastKnown.volume, 25);

  assert.deepEqual(posted, [
    "/volume/set?level=50",
    "/volume/set?level=25",
  ]);
});

test("stepDeviceVolume steps by one device unit and clamps at the range edges", async () => {
  const platform = createPlatform();
  const posted = [];
  platform.safePost = async (path) => {
    posted.push(path);
  };
  platform.refreshStateSoon = () => {};

  platform.lastKnown.volume = 25;
  await platform.stepDeviceVolume(1);
  assert.equal(platform.lastKnown.volume, 26);
  await platform.stepDeviceVolume(-1);
  assert.equal(platform.lastKnown.volume, 25);

  platform.lastKnown.volume = 50;
  await platform.stepDeviceVolume(1);
  assert.equal(platform.lastKnown.volume, 50, "does not exceed DEVICE_VOLUME_MAX");

  platform.lastKnown.volume = 0;
  await platform.stepDeviceVolume(-1);
  assert.equal(platform.lastKnown.volume, 0, "does not drop below 0");

  assert.deepEqual(posted, [
    "/volume/set?level=26",
    "/volume/set?level=25",
  ], "no request is sent when the value is already at an edge");
});

test("setMute posts the matching path and caches the new state", async () => {
  const platform = createPlatform();
  const posted = [];
  platform.safePost = async (path) => {
    posted.push(path);
  };
  platform.refreshStateSoon = () => {};

  await platform.setMute(true);
  assert.equal(platform.lastKnown.mute, true);
  await platform.setMute(false);
  assert.equal(platform.lastKnown.mute, false);

  assert.deepEqual(posted, ["/mute/on", "/mute/off"]);
});

test("request falls back to the next configured bridge host", async () => {
  const platform = new MA352Platform(
    {
      info() {},
      warn() {},
      debug() {},
    },
    {
      host: "bad-host",
      fallbackHosts: ["good-host"],
      port: 5000,
    },
    null,
  );
  platform.updateAccessoriesFromCache = () => {};
  platform.sleep = async () => {};

  const originalFetch = global.fetch;
  const requestedUrls = [];
  global.fetch = async (url) => {
    requestedUrls.push(url);
    if (url.startsWith("http://bad-host:5000")) {
      const error = new Error("fetch failed");
      error.cause = { code: "EHOSTUNREACH", message: "connect EHOSTUNREACH" };
      throw error;
    }
    return {
      ok: true,
      async json() {
        return {};
      },
    };
  };

  try {
    const response = await platform.request("/state");
    assert.equal(response.ok, true);
    assert.equal(platform.activeHost, "good-host");
    assert.equal(platform.bridgeAvailable, true);
    assert.deepEqual(requestedUrls, [
      "http://bad-host:5000/state",
      "http://bad-host:5000/state",
      "http://good-host:5000/state",
    ]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("bridge failures are logged once until connectivity returns", async () => {
  const platform = createPlatform();
  platform.hosts = ["bad-host"];
  platform.activeHost = "bad-host";

  const originalFetch = global.fetch;
  global.fetch = async () => {
    const error = new Error("fetch failed");
    error.cause = { code: "EHOSTUNREACH", message: "connect EHOSTUNREACH" };
    throw error;
  };

  try {
    await assert.rejects(platform.request("/state"));
    await assert.rejects(platform.request("/state"));
    assert.equal(platform.bridgeAvailable, false);
    assert.equal(platform.warnCalls.length, 1);
    assert.match(platform.warnCalls[0], /Bridge request failed for \/state/);
    assert.match(platform.warnCalls[0], /bad-host:5000/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("bridge recovery is logged after an outage", async () => {
  const platform = createPlatform();
  platform.hosts = ["good-host"];
  platform.primaryHost = "good-host";
  platform.activeHost = "good-host";

  let shouldFail = true;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    if (shouldFail) {
      const error = new Error("fetch failed");
      error.cause = { code: "ETIMEDOUT", message: "connect ETIMEDOUT" };
      throw error;
    }
    return {
      ok: true,
      async json() {
        return {};
      },
    };
  };

  try {
    await assert.rejects(platform.request("/state"));
    shouldFail = false;
    await platform.request("/state");
    assert.equal(platform.bridgeAvailable, true);
    assert.match(platform.infoCalls[0], /restored via good-host:5000 after 0h 0m \d+s/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("refreshState does not emit duplicate read warnings during a bridge outage", async () => {
  const platform = createPlatform();
  platform.hosts = ["bad-host"];
  platform.activeHost = "bad-host";

  const originalFetch = global.fetch;
  global.fetch = async () => {
    const error = new Error("fetch failed");
    error.cause = { code: "EHOSTUNREACH", message: "connect EHOSTUNREACH" };
    throw error;
  };

  try {
    await platform.refreshState();
    await platform.refreshState();
    assert.equal(platform.warnCalls.length, 1);
    assert.match(platform.warnCalls[0], /Bridge request failed for \/state/);
    assert.doesNotMatch(platform.warnCalls[0], /State read failed/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("primary host remains sticky after failover until an intentional recovery probe succeeds", async () => {
  const platform = createPlatform();
  platform.hosts = ["Epcilon", "192.168.5.163"];
  platform.primaryHost = "Epcilon";
  platform.activeHost = "192.168.5.163";
  platform.lastPrimaryProbeAt = Date.now();

  const originalFetch = global.fetch;
  const requestedUrls = [];
  global.fetch = async (url) => {
    requestedUrls.push(url);
    if (url.startsWith("http://192.168.5.163:5000")) {
      const error = new Error("fetch failed");
      error.cause = { code: "ETIMEDOUT", message: "connect ETIMEDOUT" };
      throw error;
    }
    return {
      ok: true,
      async json() {
        return {};
      },
    };
  };

  try {
    const response = await platform.request("/state");
    assert.equal(response.ok, true);
    assert.equal(platform.activeHost, "192.168.5.163");
    assert.deepEqual(platform.infoCalls, []);
    assert.deepEqual(requestedUrls, [
      "http://192.168.5.163:5000/state",
      "http://Epcilon:5000/state",
    ]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("primary host is promoted back only when a recovery probe succeeds", async () => {
  const platform = createPlatform();
  platform.hosts = ["Epcilon", "192.168.5.163"];
  platform.primaryHost = "Epcilon";
  platform.activeHost = "192.168.5.163";
  platform.lastPrimaryProbeAt = Date.now() - (10 * 60 * 1000);

  const originalFetch = global.fetch;
  const requestedUrls = [];
  global.fetch = async (url) => {
    requestedUrls.push(url);
    return {
      ok: true,
      async json() {
        return {};
      },
    };
  };

  try {
    const response = await platform.request("/state");
    assert.equal(response.ok, true);
    assert.equal(platform.activeHost, "Epcilon");
    assert.deepEqual(platform.infoCalls, [
      "Bridge endpoint switched to Epcilon:5000.",
    ]);
    assert.deepEqual(requestedUrls, [
      "http://Epcilon:5000/state",
    ]);
  } finally {
    global.fetch = originalFetch;
  }
});
