#!/usr/bin/env python3
"""Build the jurisdiction boundaries — counties, independent cities and D.C. —
that say where a point outside Arlington is ("the City of Falls Church",
"Fairfax County") with a local point-in-polygon test instead of a network call.

Two outputs from the same simplified polygons:

  docs/jurisdictions.json
      Clipped to the area the maps can show. Loaded by the website (main map
      lines, clicks, search, pin-drop captions).
  mcp-server/data/jurisdictions-region.json
      The wider lookup region — all of Fairfax County, the City of Fairfax,
      Falls Church, Alexandria and Arlington, plus the edges of whatever
      borders them. Bundled into the MCP worker, with the region's bbox.

Source: U.S. Census Bureau TIGERweb county layer (public domain), cached at
data/tiger/counties.geojson. Pass --fetch to refresh the cache.

    .venv/bin/python -I scripts/build_jurisdictions.py [--fetch]
"""
import json
import os
import sys
import urllib.parse
import urllib.request

from shapely.geometry import box, mapping, shape

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
RAW = os.path.join(ROOT, 'data', 'tiger', 'counties.geojson')
OUT_MAP = os.path.join(ROOT, 'docs', 'jurisdictions.json')
OUT_REGION = os.path.join(ROOT, 'mcp-server', 'data', 'jurisdictions-region.json')

TIGERWEB = ('https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/'
            'State_County/MapServer/1/query')

# Keep in sync with COUNTY_BBOX / EMBED_BOUNDS in docs/classify.js.
COUNTY_BBOX = (-77.1723, 38.8275, -77.0310, 38.9344)
MAP_BBOX = (COUNTY_BBOX[0] - 0.08, COUNTY_BBOX[1] - 0.06,
            COUNTY_BBOX[2] + 0.08, COUNTY_BBOX[3] + 0.06)

# The MCP lookup region [w, s, e, n]: Fairfax County's full extent (which
# also takes in the City of Fairfax, Falls Church, Alexandria and Arlington)
# with ~2 km of margin, widened east to contain MAP_BBOX.
LOOKUP_BBOX = (-77.56, 38.58, -76.95, 39.08)

# Clip slightly outside each box so the artificial clip edge sits beyond the
# area any lookup can reach.
PAD = 0.005

SIMPLIFY = 0.00002  # degrees, ~2 m — far inside the 80 m border threshold

# Listed first, in this order; the simplified polygons overlap by a few
# meters at shared edges and the first match wins.
PRIORITY = ['51013', '51610', '51510', '51059', '51600', '11001']


def describe(props):
    """-> (name as a map caption, name inside a sentence, state).

    `state` lets the apps skip "on the border of" across the Potomac, where
    the line is a shoreline rather than a street."""
    name, base, fips = props['NAME'], props['BASENAME'], props['STATE']
    if fips == '11':
        return 'Washington, D.C.', 'Washington, D.C.', 'DC'
    if fips == '24':
        return name, name + ', Maryland', 'MD'
    if fips != '51':
        raise SystemExit('unexpected state for %s' % name)
    if name.endswith(' city'):
        # "Fairfax" alone would read as the county.
        caption = 'City of Fairfax' if base == 'Fairfax' else base
        return caption, 'the City of ' + base, 'VA'
    if base == 'Arlington':
        return 'Arlington', 'Arlington', 'VA'
    return name, name, 'VA'


def fetch():
    query = urllib.parse.urlencode({
        'geometry': ','.join(str(v) for v in LOOKUP_BBOX),
        'geometryType': 'esriGeometryEnvelope',
        'inSR': '4326',
        'spatialRel': 'esriSpatialRelIntersects',
        'outFields': 'GEOID,NAME,BASENAME,STATE',
        'outSR': '4326',
        'geometryPrecision': '6',
        'f': 'geojson',
    })
    os.makedirs(os.path.dirname(RAW), exist_ok=True)
    with urllib.request.urlopen('%s?%s' % (TIGERWEB, query), timeout=180) as res:
        data = res.read()
    json.loads(data)['features']  # fail loudly on an error page
    with open(RAW, 'wb') as f:
        f.write(data)
    print('fetched %s (%d KB)' % (os.path.relpath(RAW, ROOT), len(data) // 1024))


def polygons(geom):
    """MultiPolygon coordinate arrays, rounded to ~1 m."""
    parts = [geom] if geom.geom_type == 'Polygon' else [
        g for g in getattr(geom, 'geoms', []) if g.geom_type == 'Polygon']
    out = []
    for p in parts:
        if p.is_empty:
            continue
        rings = mapping(p)['coordinates']
        out.append([[[round(x, 5), round(y, 5)] for x, y in ring] for ring in rings])
    return out


def clipped(features, bbox):
    clip = box(bbox[0] - PAD, bbox[1] - PAD, bbox[2] + PAD, bbox[3] + PAD)
    out = []
    for props, geom in features:
        coords = polygons(geom.intersection(clip))
        if coords:
            out.append({'type': 'Feature', 'properties': props,
                        'geometry': {'type': 'MultiPolygon', 'coordinates': coords}})
    return out


def write(path, features, extra=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    doc = dict(extra or {}, type='FeatureCollection', features=features)
    with open(path, 'w') as f:
        json.dump(doc, f, separators=(',', ':'))
    n = sum(len(r) for ft in features for p in ft['geometry']['coordinates'] for r in p)
    print('wrote %s — %d jurisdictions, %d vertices, %d KB' % (
        os.path.relpath(path, ROOT), len(features), n, os.path.getsize(path) // 1024))


def main():
    if '--fetch' in sys.argv or not os.path.exists(RAW):
        fetch()
    raw = json.load(open(RAW))['features']

    rank = {g: i for i, g in enumerate(PRIORITY)}
    raw.sort(key=lambda f: (rank.get(f['properties']['GEOID'], len(rank)),
                            f['properties']['NAME']))
    missing = set(PRIORITY) - {f['properties']['GEOID'] for f in raw}
    if missing:
        sys.exit('missing from TIGER data: %s' % ', '.join(sorted(missing)))

    # Simplify once, before clipping, so both outputs share exact geometry.
    features = []
    for f in raw:
        name, phrase, state = describe(f['properties'])
        geom = shape(f['geometry']).buffer(0).simplify(SIMPLIFY, preserve_topology=True)
        features.append(({'name': name, 'phrase': phrase, 'state': state,
                          'geoid': f['properties']['GEOID']}, geom))

    write(OUT_MAP, clipped(features, MAP_BBOX))
    region = clipped(features, LOOKUP_BBOX)
    write(OUT_REGION, region, {'bbox': list(LOOKUP_BBOX)})
    print('region: ' + ', '.join(f['properties']['name'] for f in region))


if __name__ == '__main__':
    main()
