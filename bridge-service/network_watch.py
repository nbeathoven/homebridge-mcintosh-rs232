"""Local companion to ma352-procmon. Never cycle an associated Wi-Fi link."""
import json
import logging
import os
from pathlib import Path
import socket
import subprocess
import time

STATUS = Path("/run/ma352-network/status.json")
INTERFACE = "wlan0"


def run(*args, timeout=6):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=timeout,
                                env={**os.environ, "LC_ALL": "C"})
        if result.returncode == 0:
            return result.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    return None


def observe(host):
    state = run("nmcli", "-g", "GENERAL.STATE", "device", "show", INTERFACE)
    route = run("ip", "-4", "route", "show", "default", "dev", INTERFACE)
    gateway = next((line.split()[2] for line in (route or "").splitlines()
                    if line.startswith("default via ")), None)
    reachable = bool(gateway and run("ping", "-I", INTERFACE, "-c", "1",
                                     "-W", "2", gateway) is not None)
    try:
        with socket.create_connection((host, 9645), timeout=3):
            peer = True
    except OSError:
        peer = False
    return (state or "unknown").split()[0], reachable, peer


def should_reconnect(sample, failures, since_attempt):
    # 30 = disconnected. Never interfere with activation or an unmanaged device.
    return sample == ("30", False, False) and failures >= 3 and since_attempt >= 900


def main():
    profile = os.environ.get("MA352_WIFI_UUID")
    host = os.environ.get("MA352_PEER", "SafaBridge")
    previous = None
    failures = 0
    last = float("-inf")
    attempt = 0
    while True:
        sample = observe(host)
        if previous != sample:
            logging.info("wlan0 state=%s gateway_ping=%s procmon_tcp=%s", *sample)
            previous = sample
        failures = failures + 1 if sample == ("30", False, False) else 0
        if profile and should_reconnect(sample, failures, time.monotonic() - last):
            last = time.monotonic()
            attempt = int(time.time())
            STATUS.with_suffix(".tmp").write_text(json.dumps({"attempted_at": attempt}))
            STATUS.with_suffix(".tmp").replace(STATUS)
            logging.warning("Requesting Wi-Fi profile activation")
            result = run("nmcli", "--wait", "30", "connection", "up", "uuid",
                         profile, "ifname", INTERFACE, timeout=35)
            logging.info("Activation command succeeded=%s", result is not None)
        time.sleep(60)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    main()
