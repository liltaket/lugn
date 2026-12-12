#!/usr/bin/env python3
"""Merge strings extracted by the Swift compiler into the app's String Catalogs.

Xcode's IDE updates the catalogs on build; `xcodebuild` does not. This script
reads the `.stringsdata` files the compiler emits for the Lugn target
(SWIFT_EMIT_LOC_STRINGS=YES) and, for each table (`Localizable`, and `Me` for
the Jag tab):

- adds missing keys with a Swedish value equal to the key (sv is the source);
- marks keys no longer used in code as `stale` (never deletes them);
- leaves existing entries (plural variations, edited values) untouched.

Usage (after a build with -derivedDataPath build/DerivedData):
  python3 -I scripts/sync-strings.py            # update the catalogs
  python3 -I scripts/sync-strings.py --check    # exit 1 if keys are missing
"""

import argparse
import glob
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CATALOGS = {
    "Localizable": os.path.join(ROOT, "App", "Resources", "Localizable.xcstrings"),
    "Me": os.path.join(ROOT, "App", "Features", "Me", "Me.xcstrings"),
}


def extracted_keys(derived_data: str) -> dict[str, set[str]]:
    pattern = os.path.join(
        derived_data, "Build", "Intermediates.noindex", "Lugn.build", "*", "Lugn.build", "**", "*.stringsdata"
    )
    keys: dict[str, set[str]] = {table: set() for table in CATALOGS}
    files = glob.glob(pattern, recursive=True)
    if not files:
        sys.exit(f"no .stringsdata under {derived_data}; build the Lugn scheme first")
    for path in files:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
        for table, entries in data.get("tables", {}).items():
            if table not in keys:
                sys.exit(f"{path}: no catalog for the string table {table!r}")
            keys[table].update(entry["key"] for entry in entries)
    return keys


def sync(table: str, keys: set[str], check: bool) -> bool:
    """Returns False when `check` finds missing keys."""
    with open(CATALOGS[table], encoding="utf-8") as handle:
        catalog = json.load(handle)
    strings = catalog.setdefault("strings", {})

    missing = sorted(keys - strings.keys())
    unused = sorted(k for k in strings.keys() - keys if strings[k].get("extractionState") != "stale")
    revived = sorted(k for k in keys & strings.keys() if strings[k].get("extractionState") == "stale")

    if check:
        for key in missing:
            print(f"{table}: missing: {key}")
        for key in unused:
            print(f"{table}: unused:  {key}")
        return not missing

    for key in missing:
        strings[key] = {"localizations": {"sv": {"stringUnit": {"state": "translated", "value": key}}}}
    for key in unused:
        strings[key]["extractionState"] = "stale"
    for key in revived:
        strings[key].pop("extractionState", None)

    catalog["strings"] = dict(sorted(strings.items()))
    with open(CATALOGS[table], "w", encoding="utf-8") as handle:
        json.dump(catalog, handle, ensure_ascii=False, indent=2, separators=(",", " : "))
        handle.write("\n")
    print(f"{table}: added {len(missing)}, marked stale {len(unused)}, revived {len(revived)}, total {len(strings)}")
    return True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--derived-data", default=os.path.join(ROOT, "build", "DerivedData"))
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    keys = extracted_keys(args.derived_data)
    results = [sync(table, keys[table], args.check) for table in CATALOGS]
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
