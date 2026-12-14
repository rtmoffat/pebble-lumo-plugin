#!/usr/bin/env python3
"""Package this plugin-only project into build/lumo.pbw without the Pebble SDK.

Same output as Core Devices' pack-plugin-pbw.py for plugin-only projects: an appinfo.json generated
from package.json's `pebble` block, plus the plugin script and config page it names.

    python3 scripts/pack.py
"""

import json
import os
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def appinfo_from_package(pkg):
    pebble = pkg.get("pebble", {})
    display = pebble.get("displayName") or pkg.get("name", "")
    appinfo = dict(pebble)
    appinfo["manifestVersion"] = 2
    appinfo.setdefault("shortName", display)
    appinfo.setdefault("longName", display)
    appinfo.setdefault("companyName", pkg.get("author", ""))
    appinfo.setdefault("versionLabel", pkg.get("version", "1.0.0"))
    appinfo.setdefault("sdkVersion", "3")
    appinfo.setdefault("resources", {"media": []})
    appinfo.setdefault("watchapp", {"watchface": False})
    return appinfo


def main():
    with open(os.path.join(ROOT, "package.json")) as f:
        pkg = json.load(f)
    appinfo = appinfo_from_package(pkg)
    if not appinfo.get("uuid") or not isinstance(appinfo.get("plugin"), dict):
        sys.exit("package.json's pebble block needs a uuid and a plugin")
    files = [appinfo["plugin"]["script"]]
    if isinstance(appinfo.get("configPage"), str) and not appinfo["configPage"].startswith(("http://", "https://")):
        files.append(appinfo["configPage"])

    out = os.path.join(ROOT, "build", pkg["name"] + ".pbw")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("appinfo.json", json.dumps(appinfo, indent=2))
        for name in files:
            path = os.path.join(ROOT, name)
            if not os.path.isfile(path):
                sys.exit(f"appinfo names '{name}' but {path} does not exist")
            z.write(path, name)
    print("packaged " + os.path.relpath(out, ROOT))


if __name__ == "__main__":
    main()
