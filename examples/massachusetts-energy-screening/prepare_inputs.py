#!/usr/bin/env python3
"""Acquire checked public inputs once; reproduce from a cache with Python's stdlib.

No credentials, Catalog writes, new source registrations or implicit refreshes.
"""
import argparse
import gzip
import hashlib
import io
import json
import math
from pathlib import Path
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

HERE = Path(__file__).resolve().parent
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def digest(body):
    return hashlib.sha256(body).hexdigest()


def canonical(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def checked(body, expected, label):
    if digest(body) != expected:
        raise ValueError(f"{label}: SHA-256 differs from sources.lock.json; retain the old input, review a new edition separately.")
    return body


def put(path, body):
    if path.exists():
        if path.read_bytes() != body:
            raise ValueError(f"{path} differs; choose a new cache/output directory.")
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as stream:
            stream.write(body)


def request(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "OpenGeo-community-MA-exercise/1.0"}), timeout=90) as response:
        return response.read()


def cached_file(cache, filename, source, fetch):
    path = cache / filename
    if path.exists():
        return checked(path.read_bytes(), source["sha256"], filename)
    if not fetch:
        raise FileNotFoundError(f"Missing {path}. Supply the checked file or rerun with --fetch for explicit public downloads.")
    body = checked(request(source["url"]), source["sha256"], filename)
    put(path, body)
    return body


def sheet_rows(workbook, sheet="sheet1.xml"):
    """Read ordinary OOXML cells by column, including sparse cells and rich strings."""
    with zipfile.ZipFile(io.BytesIO(workbook)) as archive:
        strings = []
        if "xl/sharedStrings.xml" in archive.namelist():
            root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
            strings = ["".join(t.text or "" for t in si.iterfind(".//s:t", NS)) for si in root]
        header = None
        with archive.open("xl/worksheets/" + sheet) as stream:
            for _, row in ET.iterparse(stream, events=("end",)):
                if row.tag != "{" + NS["s"] + "}row":
                    continue
                cells = {}
                for cell in row:
                    column = "".join(ch for ch in cell.attrib["r"] if ch.isalpha())
                    value = cell.find("s:v", NS)
                    text = value.text if value is not None else ""
                    if cell.attrib.get("t") == "s":
                        text = strings[int(text)]
                    elif cell.attrib.get("t") == "inlineStr":
                        text = "".join(t.text or "" for t in cell.iterfind(".//s:t", NS))
                    cells[column] = (text or "").strip()
                if row.attrib["r"] == "2":
                    header = cells
                elif int(row.attrib["r"]) > 2 and header:
                    yield {label: cells.get(column, "") for column, label in header.items()}
                row.clear()


def eia_plants(body, lock):
    with zipfile.ZipFile(io.BytesIO(body)) as archive:
        members = {name: checked(archive.read(name), sha, name) for name, sha in lock["members"].items()}
    generators = {}
    unique = set()
    for row in sheet_rows(members["3_1_Generator_Y2025.xlsx"]):
        if row["State"] != "MA":
            continue
        key = (row["Plant Code"], row["Generator ID"])
        if key in unique:
            raise ValueError(f"Duplicate operable generator {key}")
        unique.add(key)
        generators.setdefault(row["Plant Code"], []).append(row)
    plants, seen, rejected = [], set(), []
    for row in sheet_rows(members["2___Plant_Y2025.xlsx"]):
        code = row["Plant Code"]
        if row["State"] != "MA" or code not in generators:
            continue
        if code in seen:
            raise ValueError(f"Duplicate EIA plant {code}")
        seen.add(code)
        try:
            lon, lat = float(row["Longitude"]), float(row["Latitude"])
            if not (math.isfinite(lon) and math.isfinite(lat) and -74 < lon < -69 and 41 < lat < 43.1):
                raise ValueError("coordinate outside Massachusetts envelope")
        except ValueError:
            rejected.append(code)
            continue
        units = generators[code]
        capacities = [float(unit["Nameplate Capacity (MW)"]) if unit["Nameplate Capacity (MW)"] else None for unit in units]
        if any(value is not None and (not math.isfinite(value) or value < 0) for value in capacities):
            raise ValueError(f"Invalid capacity at {code}")
        plants.append({"type": "Feature", "id": code, "geometry": {"type": "Point", "coordinates": [lon, lat]}, "properties": {
            "plant_code": code, "plant_name": row["Plant Name"], "state": "MA", "county": row["County"],
            "city": row["City"], "inventory_year": 2025, "generator_count": len(units),
            "generator_ids": sorted(unit["Generator ID"] for unit in units),
            "statuses": sorted(set(unit["Status"] for unit in units)),
            "technologies": sorted(set(unit["Technology"] for unit in units)),
            "energy_sources": sorted(set(unit["Energy Source 1"] for unit in units)),
            "nameplate_mw": round(sum(capacities), 6) if all(value is not None for value in capacities) else None,
            "capacity_missing_count": sum(value is None for value in capacities),
            "criticality_status": "not established", "serving_feeders": None, "backup_duration_hours": None,
        }})
    if set(generators) != seen:
        raise ValueError("Some operable Massachusetts plants have no Plant workbook record")
    return {"type": "FeatureCollection", "features": sorted(plants, key=lambda f: int(f["id"]))}, {
        "ma_operable_generator_records": len(unique), "ma_plant_records": len(seen),
        "ma_plant_points": len(plants), "invalid_coordinate_plant_codes": sorted(rejected),
    }


def capture_nfhl(source, plants):
    """Retain unsimplified FEMA polygons intersecting the selected plant points.

    This is a deliberately bounded exposure query, not complete map coverage.
    """
    base = source["service"] + "/query?"
    west, south, east, north = source["bbox"]
    points = [f["geometry"]["coordinates"] for f in plants["features"]
              if west <= f["geometry"]["coordinates"][0] <= east and south <= f["geometry"]["coordinates"][1] <= north]
    common = {"where": "1=1", "geometry": json.dumps({"points": points, "spatialReference": {"wkid": 4326}}),
              "geometryType": "esriGeometryMultipoint", "inSR": "4326", "spatialRel": "esriSpatialRelIntersects"}

    def ids():
        result = json.loads(request(base + urllib.parse.urlencode({**common, "f": "json", "returnIdsOnly": "true"})))
        if "error" in result or not isinstance(result.get("objectIds"), list):
            raise ValueError(f"FEMA query failed: {result.get('error')}")
        return sorted(result["objectIds"])

    before = ids()
    features, page_receipts = [], []
    for start in range(0, len(before), 50):
        page_ids = before[start:start + 50]
        url = base + urllib.parse.urlencode({"f": "geojson", "objectIds": ",".join(map(str, page_ids)),
                                           "outFields": "*", "returnGeometry": "true", "outSR": "4326", "returnTrueCurves": "false"})
        response = request(url)
        data = json.loads(response)
        if data.get("type") != "FeatureCollection" or data.get("exceededTransferLimit") or data.get("properties", {}).get("exceededTransferLimit"):
            raise ValueError("Incomplete FEMA geometry response; no partial screen will be produced")
        found = sorted(f["properties"]["OBJECTID"] for f in data["features"])
        if found != page_ids:
            raise ValueError("FEMA page missing or duplicating requested IDs")
        features.extend(data["features"])
        page_receipts.append({"objectIds": page_ids, "responseSha256": digest(response), "url": url})
    if ids() != before:
        raise ValueError("FEMA inventory changed during capture; retain no mixed edition")
    body = canonical({"type": "FeatureCollection", "features": sorted(features, key=lambda f: f["properties"]["OBJECTID"])})
    checked(body, source["sha256"], "FEMA canonical capture")
    if len(features) != source["featureCount"]:
        raise ValueError("FEMA feature count differs from the locked capture")
    return body, page_receipts


def prepare(cache, fetch=False):
    lock = json.loads((HERE / "sources.lock.json").read_text())
    config_bytes = (HERE / "../../app/src/data/massgis-enviroscreen.json").resolve().read_bytes()
    checked(config_bytes, lock["configurationSha256"], "MassEnviroScreen configuration")
    config = json.loads(config_bytes)
    conservation = (HERE / lock["conservation"]["repositoryPath"]).resolve().read_bytes()
    checked(conservation, lock["conservation"]["sha256"], "Existing Berkshire archive")
    archive = config["sources"][0]["archive"]
    mes = cached_file(cache, "massenviroscreen.geojson.gz", lock["massenviroscreen"], fetch)
    mes_raw = checked(gzip.decompress(mes), archive["uncompressedSha256"], "Uncompressed MassEnviroScreen")
    if len(json.loads(mes_raw)["features"]) != archive["featureCount"]:
        raise ValueError("MassEnviroScreen archive feature count differs")
    body = cached_file(cache, "eia8602025.zip", lock["infrastructure"], fetch)
    plants, inventory = eia_plants(body, lock["infrastructure"])
    put(cache / "plants.geojson", canonical(plants))
    nfhl_path = cache / "nfhl.geojson"
    if nfhl_path.exists():
        checked(nfhl_path.read_bytes(), lock["floodZones"]["sha256"], "FEMA canonical capture")
    elif fetch:
        nfhl, pages = capture_nfhl(lock["floodZones"], plants)
        put(nfhl_path, nfhl)
        put(cache / "nfhl-pages.json", canonical(pages))
    else:
        raise FileNotFoundError(f"Missing {nfhl_path}. Supply the checked capture or use --fetch.")
    receipt = {"schemaVersion": 1, "lockSha256": digest((HERE / "sources.lock.json").read_bytes()),
               "infrastructure": inventory, "mesFeatureCount": archive["featureCount"],
               "plantsSha256": digest(canonical(plants)), "nfhlSha256": lock["floodZones"]["sha256"],
               "conservationSha256": lock["conservation"]["sha256"], "catalogWrites": 0}
    put(cache / "inputs.receipt.json", canonical(receipt))
    print(json.dumps({"cache": str(cache), **receipt}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--fetch", action="store_true", help="Download missing checked inputs; never replace or silently refresh a cached input")
    args = parser.parse_args()
    prepare(args.cache.resolve(), args.fetch)
