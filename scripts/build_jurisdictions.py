#!/usr/bin/env python3
"""Build docs/jurisdictions.json — the counties / independent cities / D.C.
around Arlington, clipped to the area the maps can show.

The site and the MCP server use it to say which jurisdiction a point just
outside Arlington is in ("the City of Falls Church", "Fairfax County") with a
local point-in-polygon test instead of a network call, and to draw the lines
on the main map.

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
OUT = os.path.join(ROOT, 'docs', 'jurisdictions.json')

TIGERWEB = ('https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/'
            'State_County/MapServer/1/query')

# GEOID -> (name as a map caption, name inside a sentence, state).
# `state` lets the apps skip "on the border of" across the Potomac, where the
# line is a shoreline rather than a street.
JURISDICTIONS = {
    '51013': ('Arlington', 'Arlington', 'VA'),
    '51610': ('Falls Church', 'the City of Falls Church', 'VA'),
    '51510': ('Alexandria', 'the City of Alexandria', 'VA'),
    '51059': ('Fairfax County', 'Fairfax County', 'VA'),
    '11001': ('Washington, D.C.', 'Washington, D.C.', 'DC'),
    '24031': ('Montgomery County', 'Montgomery County, Maryland', 'MD'),
    '24033': ("Prince George's County", "Prince George's County, Maryland", 'MD'),
}

# Keep in sync with COUNTY_BBOX / EMBED_BOUNDS in docs/classify.js. The clip
# box is slightly larger so the artificial clip edge sits outside the area any
# lookup can reach.
COUNTY_BBOX = (-77.1723, 38.8275, -77.0310, 38.9344)
PAD = 0.005
CLIP = box(COUNTY_BBOX[0] - 0.08 - PAD, COUNTY_BBOX[1] - 0.06 - PAD,
           COUNTY_BBOX[2] + 0.08 + PAD, COUNTY_BBOX[3] + 0.06 + PAD)

SIMPLIFY = 0.00002  # degrees, ~2 m — far inside the 80 m border threshold


def fetch():
    query = urllib.parse.urlencode({
        'where': 'GEOID IN (%s)' % ','.join("'%s'" % g for g in JURISDICTIONS),
        'outFields': 'GEOID,NAME,BASENAME,STATE',
        'outSR': '4326',
        'geometryPrecision': '6',
        'f': 'geojson',
    })
    os.makedirs(os.path.dirname(RAW), exist_ok=True)
    with urllib.request.urlopen('%s?%s' % (TIGERWEB, query), timeout=120) as res:
        data = res.read()
    json.loads(data)  # fail loudly on an error page
    with open(RAW, 'wb') as f:
        f.write(data)
    print('fetched %s (%d KB)' % (os.path.relpath(RAW, ROOT), len(data) // 1024))


def polygons(geom):
    """MultiPolygon coordinate arrays, rounded to ~1 m."""
    geom = geom.simplify(SIMPLIFY, preserve_topology=True)
    parts = [geom] if geom.geom_type == 'Polygon' else [
        g for g in geom.geoms if g.geom_type == 'Polygon']
    out = []
    for p in parts:
        rings = mapping(p)['coordinates']
        out.append([[[round(x, 5), round(y, 5)] for x, y in ring] for ring in rings])
    return out


def main():
    if '--fetch' in sys.argv or not os.path.exists(RAW):
        fetch()
    raw = json.load(open(RAW))

    by_geoid = {f['properties']['GEOID']: f for f in raw['features']}
    missing = set(JURISDICTIONS) - set(by_geoid)
    if missing:
        sys.exit('missing from TIGER data: %s' % ', '.join(sorted(missing)))

    features = []
    for geoid, (name, phrase, state) in JURISDICTIONS.items():
        geom = shape(by_geoid[geoid]['geometry']).buffer(0).intersection(CLIP)
        coords = polygons(geom)
        features.append({
            'type': 'Feature',
            'properties': {'name': name, 'phrase': phrase, 'state': state,
                           'geoid': geoid},
            'geometry': {'type': 'MultiPolygon', 'coordinates': coords},
        })
        print('%-24s %5d vertices' % (name, sum(len(r) for p in coords for r in p)))

    with open(OUT, 'w') as f:
        json.dump({'type': 'FeatureCollection', 'features': features}, f,
                  separators=(',', ':'))
    print('wrote %s (%d KB)' % (os.path.relpath(OUT, ROOT), os.path.getsize(OUT) // 1024))


if __name__ == '__main__':
    main()
