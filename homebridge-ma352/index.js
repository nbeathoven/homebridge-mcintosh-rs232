"use strict";

const PLUGIN_NAME = "@nbeathoven/homebridge-ma352";
const PLATFORM_NAME = "MA352Platform";
const DEVICE_VOLUME_MAX = 50;
const HOMEKIT_VOLUME_MAX = 100;
const VOLUME_BUTTON_STEP = 1;
const REQUEST_TIMEOUT_MS = 2000;
const READ_TIMEOUT_MS = 3500;
const STATE_REFRESH_INTERVAL_MS = 5000;
const WRITE_REFRESH_DELAY_MS = 250;
const PRIMARY_HOST_RETRY_DELAY_MS = 1000;
const PRIMARY_RECOVERY_PROBE_INTERVAL_MS = 5 * 60 * 1000;

class MA352Platform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;

    this.deviceName = this.config.name || "McIntosh Amp";
    this.port = this.config.port || 5000;
    this.mainKey = "ma352-main";
    this.hosts = this.buildBridgeHosts();
    this.primaryHost = this.hosts[0];
    this.activeHost = this.primaryHost;
    this.lastPrimaryProbeAt = 0;

    this.accessories = new Map();
    this.lastKnown = {
      power: false,
      mute: false,
      volume: 0,
      input: null,
    };
    this.refreshInFlight = null;
    this.refreshTimer = null;
    this.statePollTimer = null;
    this.hasAppliedStateSnapshot = false;
    this.speakerService = null;
    this.volumeSliderService = null;
    this.bridgeAvailable = true;
    this.volumeRevision = 0;
    this.volumePending = false;
    this.volumeSettleUntil = 0;
    this.awaitingSync = false;
    this.lastNetworkAttempt = 0;
    this.lastBridgeFailureSummary = null;

    this.inputMap = this.buildInputMap();

    if (!api) {
      return;
    }

    this.api.on("didFinishLaunching", () => {
      this.log.info("MA352 platform initialized; configuring accessories.");
      this.setupAccessories();
      this.refreshStateSoon();
      this.startStatePolling();
    });

    this.api.on("shutdown", () => {
      this.stopTimers();
    });
  }

  stopTimers() {
    if (this.statePollTimer) {
      clearInterval(this.statePollTimer);
      this.statePollTimer = null;
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  buildInputMap() {
    const map = new Map();
    const inputs = Array.isArray(this.config.inputs) ? this.config.inputs : null;
    if (inputs && inputs.length > 0) {
      for (const entry of inputs) {
        const value = Number(entry?.value);
        const name = String(entry?.name || "").trim();
        if (!Number.isInteger(value) || value < 1 || value > 9 || !name) {
          this.log.warn(`Invalid input entry skipped: ${JSON.stringify(entry)}`);
          continue;
        }
        if (map.has(value)) {
          this.log.warn(`Duplicate input value ${value} skipped.`);
          continue;
        }
        map.set(value, name);
      }
      return map;
    }

    map.set(1, "MC");
    map.set(2, "MM");
    map.set(3, "CD1");
    map.set(4, "CD2");
    map.set(5, "DVD");
    map.set(6, "AUX");
    map.set(7, "Server");
    map.set(8, "D2A");
    map.set(9, "Tuner");
    return map;
  }

  buildBridgeHosts() {
    const hosts = [];
    const configured = [this.config.host || "127.0.0.1"];
    if (Array.isArray(this.config.fallbackHosts)) {
      configured.push(...this.config.fallbackHosts);
    }

    for (const rawHost of configured) {
      const host = String(rawHost || "").trim();
      if (!host || hosts.includes(host)) {
        continue;
      }
      hosts.push(host);
    }

    return hosts.length > 0 ? hosts : ["127.0.0.1"];
  }

  shouldProbePrimaryHost(now = Date.now()) {
    if (!this.primaryHost || !this.hosts.includes(this.primaryHost)) {
      return false;
    }
    if (!this.activeHost || !this.hosts.includes(this.activeHost)) {
      return true;
    }
    if (this.activeHost === this.primaryHost) {
      return true;
    }
    return (now - this.lastPrimaryProbeAt) >= PRIMARY_RECOVERY_PROBE_INTERVAL_MS;
  }

  orderedBridgeHosts(now = Date.now()) {
    const ordered = [];
    const shouldProbePrimary = this.shouldProbePrimaryHost(now);

    if (shouldProbePrimary) {
      ordered.push(this.primaryHost);
      this.lastPrimaryProbeAt = now;
    }

    if (this.activeHost && this.hosts.includes(this.activeHost) && !ordered.includes(this.activeHost)) {
      ordered.push(this.activeHost);
    }

    for (const host of this.hosts) {
      if (!ordered.includes(host)) {
        ordered.push(host);
      }
    }

    return ordered.length > 0 ? ordered : [...this.hosts];
  }

  buildBridgeAttemptPlan(ordered = this.orderedBridgeHosts()) {
    if (ordered.length === 0) {
      return [];
    }

    const attempts = [{ host: ordered[0] }];
    if (ordered[0] === this.primaryHost) {
      attempts.push({
        host: ordered[0],
        retryDelayMs: PRIMARY_HOST_RETRY_DELAY_MS,
      });
    }

    for (let index = 1; index < ordered.length; index += 1) {
      attempts.push({ host: ordered[index] });
    }

    return attempts;
  }

  shouldPromoteHost(host, orderedHosts) {
    if (!host || !this.hosts.includes(host)) {
      return false;
    }
    if (!this.activeHost || !this.hosts.includes(this.activeHost)) {
      return true;
    }
    if (host === this.activeHost) {
      return true;
    }
    if (this.activeHost === this.primaryHost) {
      return true;
    }
    if (host !== this.primaryHost) {
      return true;
    }
    return orderedHosts[0] === this.primaryHost;
  }

  async sleep(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  endpointUrl(host, path) {
    return `http://${host}:${this.port}${path}`;
  }

  endpointLabel(host) {
    return `${host}:${this.port}`;
  }

  configureAccessory(accessory) {
    this.accessories.set(accessory.UUID, accessory);
  }

  setupAccessories() {
    const mainAccessory = this.getOrCreateAccessory(this.deviceName, this.mainKey);
    this.removeStaleAccessories(mainAccessory.UUID);
    const tvService = this.setupTelevision(mainAccessory);
    this.setupMute(mainAccessory);
    this.setupSpeaker(mainAccessory, tvService);
    this.setupVolumeSlider(mainAccessory);
  }

  getOrCreateAccessory(name, key) {
    const uuid = this.api.hap.uuid.generate(key);
    if (this.accessories.has(uuid)) {
      return this.accessories.get(uuid);
    }

    const accessory = new this.api.platformAccessory(name, uuid);
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.set(uuid, accessory);
    return accessory;
  }

  removeStaleAccessories(keepUuid) {
    const stale = [];
    for (const [uuid, accessory] of this.accessories.entries()) {
      if (uuid !== keepUuid) {
        stale.push(accessory);
      }
    }
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      for (const accessory of stale) {
        this.accessories.delete(accessory.UUID);
      }
    }
  }

  setupTelevision(accessory) {
    const Service = this.api.hap.Service;
    const Characteristic = this.api.hap.Characteristic;

    const tvService = accessory.getService(Service.Television) ||
      accessory.addService(Service.Television, this.deviceName);

    accessory.category = this.api.hap.Categories.TELEVISION;
    accessory.primaryService = tvService;

    tvService.setCharacteristic(Characteristic.ConfiguredName, this.deviceName);
    tvService.setCharacteristic(
      Characteristic.SleepDiscoveryMode,
      Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE,
    );

    tvService.getCharacteristic(Characteristic.Active)
      .onSet(async (value) => {
        const isOn = Boolean(value);
        this.lastKnown.power = isOn;
        const path = isOn ? "/power/on" : "/power/off";
        await this.safePost(path, "power");
        this.refreshStateSoon(WRITE_REFRESH_DELAY_MS);
      })
      .onGet(() => {
        return this.getCachedPower();
      });

    if (this.inputMap.size > 0) {
      this.setupInputs(accessory, tvService);
      tvService.getCharacteristic(Characteristic.ActiveIdentifier)
        .onSet(async (value) => {
          const identifier = Number(value);
          if (!this.inputMap.has(identifier)) {
            return;
          }
          await this.safeSetInput(identifier);
          this.lastKnown.input = identifier;
          tvService.updateCharacteristic(Characteristic.ActiveIdentifier, identifier);
          this.refreshStateSoon(WRITE_REFRESH_DELAY_MS);
        })
        .onGet(() => {
          const current = this.getCachedInput();
          if (typeof current === "number") {
            return current;
          }
          const first = this.inputMap.keys().next().value;
          return Number.isInteger(first) ? first : 1;
        });
    }

    return tvService;
  }

  setupMute(accessory) {
    const Service = this.api.hap.Service;
    const Characteristic = this.api.hap.Characteristic;

    const service = accessory.getService(Service.Switch) || accessory.addService(Service.Switch, "MA352 Mute");
    service.getCharacteristic(Characteristic.On)
      .onSet(async (value) => {
        await this.setMute(Boolean(value));
      })
      .onGet(() => {
        return this.getCachedMute();
      });
  }

  setupSpeaker(accessory, tvService) {
    const Service = this.api.hap.Service;
    const Characteristic = this.api.hap.Characteristic;

    // Volume is controlled two ways that stay in sync: this TelevisionSpeaker
    // (hardware volume buttons / Control Center Remote) and a Lightbulb dimmer
    // slider tile added by setupVolumeSlider.
    const speaker = accessory.getService(Service.TelevisionSpeaker) ||
      accessory.addService(Service.TelevisionSpeaker, `${this.deviceName} Volume`);
    this.speakerService = speaker;

    speaker.setCharacteristic(Characteristic.Active, Characteristic.Active.ACTIVE);
    speaker.setCharacteristic(
      Characteristic.VolumeControlType,
      Characteristic.VolumeControlType.ABSOLUTE,
    );

    // Hardware volume buttons (while the TV remote is on screen) send
    // increment/decrement events; step the device volume accordingly.
    speaker.getCharacteristic(Characteristic.VolumeSelector)
      .onSet((value) => {
        const direction = value === Characteristic.VolumeSelector.INCREMENT ? 1 : -1;
        void this.stepDeviceVolume(direction);
      });

    speaker.getCharacteristic(Characteristic.Volume)
      .onSet(async (value) => {
        await this.setDeviceVolume(value);
      })
      .onGet(() => {
        return this.deviceToHomekitVolume(this.getCachedVolume());
      });

    speaker.getCharacteristic(Characteristic.Mute)
      .onSet(async (value) => {
        await this.setMute(Boolean(value));
      })
      .onGet(() => {
        return this.getCachedMute();
      });

    tvService.addLinkedService(speaker);
  }

  setupVolumeSlider(accessory) {
    const Service = this.api.hap.Service;
    const Characteristic = this.api.hap.Characteristic;

    // Migrate off the older Fan volume tile (used in 1.1.0-1.2.1).
    const staleFan = accessory.getService(Service.Fan);
    if (staleFan) {
      accessory.removeService(staleFan);
    }

    // A Lightbulb gives a visible, draggable 0-100 dimmer slider tile in the
    // Home app (the TelevisionSpeaker has no slider). HomeKit categorizes it as
    // a light, but the On toggle is a no-op so light scenes never change the
    // volume level. Both controls drive the same device volume and stay in sync.
    const slider = accessory.getService(Service.Lightbulb) ||
      accessory.addService(Service.Lightbulb, `${this.deviceName} Volume`);
    this.volumeSliderService = slider;

    slider.getCharacteristic(Characteristic.On)
      .onSet(async () => {
        // Keep the slider always available; ignore On/Off toggles.
      })
      .onGet(() => true);

    slider.getCharacteristic(Characteristic.Brightness)
      .setProps({ minValue: 0, maxValue: HOMEKIT_VOLUME_MAX, minStep: 1 })
      .onSet(async (value) => {
        await this.setDeviceVolume(value);
      })
      .onGet(() => {
        return this.deviceToHomekitVolume(this.getCachedVolume());
      });
  }

  pushVolumeToCharacteristics(deviceLevel) {
    const Characteristic = this.api?.hap?.Characteristic;
    if (!Characteristic) {
      return;
    }
    const homekitValue = this.deviceToHomekitVolume(deviceLevel);
    if (this.speakerService) {
      this.speakerService.updateCharacteristic(Characteristic.Volume, homekitValue);
    }
    if (this.volumeSliderService) {
      this.volumeSliderService.updateCharacteristic(Characteristic.Brightness, homekitValue);
    }
  }

  async setMute(isOn) {
    this.lastKnown.mute = isOn;
    await this.safePost(isOn ? "/mute/on" : "/mute/off", "mute");
    this.refreshStateSoon(WRITE_REFRESH_DELAY_MS);
  }

  async setDeviceVolume(homekitValue) {
    const level = this.homekitToDeviceVolume(homekitValue);
    return this.writeVolume(level);
  }

  async writeVolume(level) {
    const revision = ++this.volumeRevision;
    this.volumePending = true;
    this.lastKnown.volume = level;
    const accepted = await this.safePost(`/volume/set?level=${level}`, "volume");
    if (revision !== this.volumeRevision) return;
    this.volumePending = false;
    this.volumeSettleUntil = accepted === false ? 0 : Date.now() + 1000;
    if (accepted !== false) this.pushVolumeToCharacteristics(level);
    this.refreshStateSoon(WRITE_REFRESH_DELAY_MS);
  }

  async stepDeviceVolume(direction) {
    const current = this.getLastKnownDeviceVolume();
    const next = Math.max(0, Math.min(DEVICE_VOLUME_MAX, current + direction * VOLUME_BUTTON_STEP));
    if (next === current) {
      return;
    }
    return this.writeVolume(next);
  }

  setupInputs(accessory, tvService) {
    const Service = this.api.hap.Service;
    const Characteristic = this.api.hap.Characteristic;

    const validSubtypes = new Set();
    for (const [value, label] of this.inputMap.entries()) {
      const subtype = `input-${value}`;
      validSubtypes.add(subtype);
      const inputService = accessory.getServiceById(Service.InputSource, subtype) ||
        accessory.addService(Service.InputSource, label, subtype);

      inputService.setCharacteristic(Characteristic.Identifier, value);
      inputService.setCharacteristic(Characteristic.ConfiguredName, label);
      inputService.setCharacteristic(Characteristic.IsConfigured, Characteristic.IsConfigured.CONFIGURED);
      inputService.setCharacteristic(Characteristic.InputSourceType, Characteristic.InputSourceType.OTHER);

      tvService.addLinkedService(inputService);
    }

    for (const service of accessory.services) {
      if (service.UUID !== Service.InputSource.UUID) {
        continue;
      }
      if (!validSubtypes.has(service.subtype)) {
        accessory.removeService(service);
      }
    }
  }

  startStatePolling() {
    if (this.statePollTimer) {
      clearInterval(this.statePollTimer);
    }
    this.statePollTimer = setInterval(() => {
      this.refreshStateSoon();
    }, STATE_REFRESH_INTERVAL_MS);
  }

  refreshStateSoon(delayMs = 0) {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshState();
    }, delayMs);
  }

  async refreshState() {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    this.refreshInFlight = (async () => {
      try {
        const revision = this.volumeRevision;
        const pending = this.volumePending;
        const started = Date.now();
        const res = await this.request("/state", { timeoutMs: READ_TIMEOUT_MS });
        const data = await res.json();
        if (data && typeof data === "object") {
          // Keep power, mute and input fresh even if this read predates a write.
          if (pending || revision !== this.volumeRevision ||
              (started < this.volumeSettleUntil && data.volume !== this.lastKnown.volume)) {
            delete data.volume;
          }
          this.applyStateSnapshot(data);
          const attempt = data.network_recovery?.attempted_at;
          if (Number.isSafeInteger(attempt) && attempt > this.lastNetworkAttempt) {
            if (attempt >= this.outageStartedSeconds && attempt <= Date.now() / 1000) {
              this.log.info("Bridge reports a Wi-Fi reconnect attempt during the outage.");
            }
            this.lastNetworkAttempt = attempt;
          }
          if (this.awaitingSync && typeof data.power === "boolean" &&
              typeof data.volume === "number" && typeof data.mute === "boolean") {
            this.log.info("Bridge state synchronized.");
            this.awaitingSync = false;
          }
        }
      } catch (err) {
        this.logReadFailure("State", err);
      } finally {
        this.refreshInFlight = null;
      }
    })();

    return this.refreshInFlight;
  }

  applyStateSnapshot(snapshot) {
    const previous = { ...this.lastKnown };

    if (typeof snapshot.power === "boolean") {
      this.lastKnown.power = snapshot.power;
    }
    if (typeof snapshot.mute === "boolean") {
      this.lastKnown.mute = snapshot.mute;
    }
    if (typeof snapshot.volume === "number") {
      this.lastKnown.volume = this.normalizeDeviceVolume(snapshot.volume);
    }
    if (typeof snapshot.input === "number") {
      const value = Math.round(Number(snapshot.input));
      if (this.inputMap.has(value)) {
        this.lastKnown.input = value;
      }
    }

    this.logStateChanges(previous, this.lastKnown);
    this.hasAppliedStateSnapshot = true;
    this.updateAccessoriesFromCache();
  }

  logStateChanges(previous, current) {
    if (!this.hasAppliedStateSnapshot) {
      return;
    }

    if (previous.power !== current.power) {
      this.log.info(`Power changed: ${this.formatPower(previous.power)} -> ${this.formatPower(current.power)}`);
    }
    if (previous.mute !== current.mute) {
      this.log.info(`Mute changed: ${previous.mute} -> ${current.mute}`);
    }
    if (previous.volume !== current.volume) {
      this.log.info(`Volume changed: ${previous.volume} -> ${current.volume}`);
    }
    if (previous.input !== current.input) {
      this.log.info(`Input changed: ${this.formatInput(previous.input)} -> ${this.formatInput(current.input)}`);
    }
  }

  formatPower(value) {
    if (value === null || value === undefined) {
      return "unknown";
    }
    return value ? "on" : "off";
  }

  formatInput(value) {
    if (value === null || value === undefined) {
      return "unknown";
    }
    if (this.inputMap.has(value)) {
      return `${value} (${this.inputMap.get(value)})`;
    }
    return String(value);
  }

  updateAccessoriesFromCache() {
    const Service = this.api?.hap?.Service;
    const Characteristic = this.api?.hap?.Characteristic;
    if (!Service || !Characteristic) {
      return;
    }

    const accessory = this.accessories.get(this.api.hap.uuid.generate(this.mainKey));
    if (!accessory) {
      return;
    }

    const tvService = accessory.getService(Service.Television);
    if (tvService) {
      tvService.updateCharacteristic(Characteristic.Active, this.lastKnown.power);
      if (typeof this.lastKnown.input === "number") {
        tvService.updateCharacteristic(Characteristic.ActiveIdentifier, this.lastKnown.input);
      }
    }

    const muteService = accessory.getService(Service.Switch);
    if (muteService) {
      muteService.updateCharacteristic(Characteristic.On, this.lastKnown.mute);
    }

    const speakerService = accessory.getService(Service.TelevisionSpeaker);
    if (speakerService) {
      speakerService.updateCharacteristic(
        Characteristic.Volume,
        this.deviceToHomekitVolume(this.lastKnown.volume),
      );
      speakerService.updateCharacteristic(Characteristic.Mute, this.lastKnown.mute);
    }

    const sliderService = accessory.getService(Service.Lightbulb);
    if (sliderService) {
      sliderService.updateCharacteristic(
        Characteristic.Brightness,
        this.deviceToHomekitVolume(this.lastKnown.volume),
      );
    }
  }

  getCachedPower() {
    this.refreshStateSoon();
    return this.lastKnown.power;
  }

  getCachedMute() {
    this.refreshStateSoon();
    return this.lastKnown.mute;
  }

  getCachedVolume() {
    this.refreshStateSoon();
    return this.getLastKnownDeviceVolume();
  }

  getCachedInput() {
    this.refreshStateSoon();
    return this.lastKnown.input;
  }

  normalizeDeviceVolume(value) {
    return Math.max(0, Math.min(DEVICE_VOLUME_MAX, Math.round(Number(value))));
  }

  getLastKnownDeviceVolume() {
    return Number.isFinite(this.lastKnown.volume) ? this.lastKnown.volume : 0;
  }

  // HomeKit volume is 0-100 but the device is 0-50, so this mapping is lossy:
  // adjacent HomeKit values can round to the same device level and read back
  // one step off. That is expected given the coarser device range.
  homekitToDeviceVolume(value) {
    const homekitValue = Math.max(0, Math.min(HOMEKIT_VOLUME_MAX, Math.round(Number(value))));
    return Math.round((homekitValue / HOMEKIT_VOLUME_MAX) * DEVICE_VOLUME_MAX);
  }

  deviceToHomekitVolume(value) {
    const deviceValue = this.normalizeDeviceVolume(value);
    return Math.round((deviceValue / DEVICE_VOLUME_MAX) * HOMEKIT_VOLUME_MAX);
  }

  async safeSetInput(value) {
    try {
      await this.request(`/input/set?value=${value}`, { method: "POST" });
    } catch (err) {
      this.log.warn(`Input request failed: ${err.message || err}`);
    }
  }

  async safePost(path, label) {
    try {
      await this.request(path, { method: "POST" });
      return true;
    } catch (err) {
      this.log.warn(`${label} request failed: ${err.message || err}`);
      return false;
    }
  }

  logReadFailure(label, err) {
    if (err?.bridgeFailureLogged) {
      return;
    }
    if (this.isAbortError(err)) {
      this.log.debug?.(`${label} read timed out; keeping last known value.`);
      return;
    }
    this.log.warn(`${label} read failed: ${err.message || err}`);
  }

  isAbortError(err) {
    if (!err) {
      return false;
    }
    return err.name === "AbortError" || err.message === "This operation was aborted";
  }

  async request(path, options = {}) {
    const { timeoutMs = REQUEST_TIMEOUT_MS, ...fetchOptions } = options;
    const attempts = [];
    const now = Date.now();
    const orderedHosts = this.orderedBridgeHosts(now);
    const attemptPlan = this.buildBridgeAttemptPlan(orderedHosts);

    for (const plan of attemptPlan) {
      const { host, retryDelayMs = 0 } = plan;
      if (retryDelayMs > 0) {
        await this.sleep(retryDelayMs);
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      let response;
      try {
        response = await fetch(this.endpointUrl(host, path), {
          ...fetchOptions,
          signal: controller.signal,
        });
      } catch (err) {
        attempts.push({
          host,
          summary: this.formatRequestError(err),
        });
        if (this.isRetryableRequestError(err)) {
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        this.noteBridgeAvailable(host, { promote: this.shouldPromoteHost(host, orderedHosts) });
        let detail = "";
        try {
          const data = await response.json();
          if (data && typeof data.error === "string") {
            detail = data.error;
          } else {
            detail = JSON.stringify(data);
          }
        } catch (err) {
          try {
            detail = await response.text();
          } catch (textErr) {
            detail = "";
          }
        }
        const suffix = detail ? `: ${detail}` : "";
        throw new Error(`HTTP ${response.status} for ${path} via ${this.endpointLabel(host)}${suffix}`);
      }

      this.noteBridgeAvailable(host, { promote: this.shouldPromoteHost(host, orderedHosts) });
      return response;
    }

    const error = new Error(this.buildBridgeFailureMessage(path, attempts));
    this.noteBridgeUnavailable(error.message);
    error.bridgeFailureLogged = true;
    throw error;
  }

  isRetryableRequestError(err) {
    if (this.isAbortError(err)) {
      return true;
    }
    if (!err) {
      return false;
    }
    if (err.message === "fetch failed") {
      return true;
    }
    const code = err.cause?.code;
    return [
      "ECONNREFUSED",
      "ECONNRESET",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "ETIMEDOUT",
      "EAI_AGAIN",
      "ENOTFOUND",
    ].includes(code);
  }

  formatRequestError(err) {
    if (!err) {
      return "unknown error";
    }
    const parts = [];
    if (this.isAbortError(err)) {
      parts.push("timeout");
    } else if (err.message) {
      parts.push(err.message);
    } else {
      parts.push(String(err));
    }
    if (err.cause?.code) {
      parts.push(err.cause.code);
    }
    if (err.cause?.message && err.cause.message !== err.message) {
      parts.push(err.cause.message);
    }
    return parts.join(" | ");
  }

  buildBridgeFailureMessage(path, attempts) {
    const formattedAttempts = attempts.map(({ host, summary }) => {
      return `${this.endpointLabel(host)} (${summary})`;
    });
    return `Bridge request failed for ${path}; attempted ${formattedAttempts.join(", ")}`;
  }

  noteBridgeUnavailable(summary) {
    if (this.bridgeAvailable) {
      this.outageStartedSeconds = Math.floor(Date.now() / 1000);
      this.outageReminderSent = false;
    } else if (!this.outageReminderSent && Date.now() / 1000 - this.outageStartedSeconds >= 300) {
      this.outageReminderSent = true;
      this.log.warn("Bridge still unreachable after 5 minutes; continuing to retry.");
      return false;
    } else if (this.lastBridgeFailureSummary === summary) {
      return false;
    }

    this.bridgeAvailable = false;
    this.lastBridgeFailureSummary = summary;
    this.log.warn(`${summary}; keeping last known state until connectivity returns.`);
    this.updateAccessoriesFromCache();
    return true;
  }

  noteBridgeAvailable(host, { promote = true } = {}) {
    const previousHost = this.activeHost;
    const wasUnavailable = !this.bridgeAvailable;

    this.bridgeAvailable = true;
    this.lastBridgeFailureSummary = null;
    if (promote) {
      this.activeHost = host;
    }

    if (wasUnavailable) {
      const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - this.outageStartedSeconds);
      const duration = `${Math.floor(elapsed / 3600)}h ${Math.floor(elapsed / 60) % 60}m ${elapsed % 60}s`;
      this.log.info(`Bridge connectivity restored via ${this.endpointLabel(host)} after ${duration}.`);
      this.awaitingSync = true;
      this.updateAccessoriesFromCache();
    } else if (promote && previousHost && previousHost !== host) {
      this.log.info(`Bridge endpoint switched to ${this.endpointLabel(host)}.`);
    }
  }
}

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, MA352Platform);
};

module.exports.MA352Platform = MA352Platform;
