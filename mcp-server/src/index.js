/* ARLnow Arlington Neighborhood Lookup — remote MCP server (Cloudflare Worker).
 *
 * Exposes the same neighborhood classification as map.arlnow.com to Claude as a
 * connector. Reuses the website's exact border algorithm (docs/classify.js)
 * and polygon data so answers can never drift from the public map.
 *
 * SCOPE GUARD — Arlington and the Northern Virginia jurisdictions around it.
 * Addresses are geocoded by Arlington County GIS first, then Virginia's
 * statewide geocoder (VGIN), then the U.S. Census geocoder, and anything
 * outside the lookup region is discarded: the answer
 * is a flat "not found" with NO coordinates or matched address, so the server
 * cannot be repurposed as a general geocoder. Two regions:
 *   - lookups: all of Fairfax County, the City of Fairfax, Falls Church,
 *     Alexandria and Arlington, plus the edges of what borders them (the bbox
 *     in data/jurisdictions-region.json);
 *   - pin embeds: EMBED_BOUNDS, the few miles around Arlington that the embed
 *     map can show.
 * A point outside Arlington gets its jurisdiction from the bundled boundaries
 * (built by scripts/build_jurisdictions.py); neighborhoods exist for
 * Arlington only.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpAgent } from 'agents/mcp';
import { z } from 'zod';
import { locate, parseBlock, describe, inEmbedArea } from '../../docs/classify.js';
import neighborhoods from '../../docs/neighborhoods.json';
import countyData from '../../docs/county.json';
// Same polygons as the site's docs/jurisdictions.json, clipped to the wider
// lookup region instead of the map area.
import jurisdictions from '../data/jurisdictions-region.json';

const countyRing = countyData.ring;

const [LOOKUP_W, LOOKUP_S, LOOKUP_E, LOOKUP_N] = jurisdictions.bbox;
function inLookupArea(lng, lat) {
  return lng >= LOOKUP_W && lng <= LOOKUP_E && lat >= LOOKUP_S && lat <= LOOKUP_N;
}

// Neighborhood (Arlington) or jurisdiction (just outside it) for a point.
function locatePoint(lng, lat) {
  return locate(neighborhoods, countyRing, jurisdictions, lng, lat);
}

const ARL_GEOCODER =
  'https://arlgis.arlingtonva.us/arcgis/rest/services/Geoprocessing/' +
  'Composite_AddPnt_Stnet/GeocodeServer/findAddressCandidates';
// Virginia's statewide locator (VGIN): building-level address points for
// every locality, so it places Fairfax County, Falls Church and Alexandria
// addresses the way Arlington GIS places Arlington ones.
const VA_GEOCODER =
  'https://vginmaps.vdem.virginia.gov/arcgis/rest/services/Geocoding/' +
  'VGIN_Composite_Locator/GeocodeServer/findAddressCandidates';
const CENSUS = 'https://geocoding.geo.census.gov/geocoder';

// Arlington County's own geocoder — authoritative for the county, and it
// returns no candidates for anything outside it.
async function geocodeArlington(query) {
  const url = `${ARL_GEOCODER}?${new URLSearchParams({
    SingleLine: query,
    outSR: '4326',
    outFields: 'Loc_name,Addr_type',
    maxLocations: '5',
    f: 'json',
  })}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const data = await res.json();
  // A bare StreetName hit is the street's centroid, not the address — it's
  // what the locator returns for out-of-county numbers on in-county streets.
  const ok = (data.candidates || []).filter((c) =>
    c.score >= 80 && c.attributes?.Addr_type !== 'StreetName');
  if (!ok.length) return null;
  ok.sort((a, b) =>
    (b.score - a.score) ||
    ((b.attributes?.Addr_type === 'PointAddress') - (a.attributes?.Addr_type === 'PointAddress')));
  const c = ok[0];
  return { lng: c.location.x, lat: c.location.y, matched: c.address };
}

// Only real address matches — not a street's centroid, a ZIP code or a
// landmark guess.
const VA_ADDR_TYPES = new Set([
  'PointAddress', 'Subaddress', 'StreetAddress', 'StreetAddressExt', 'StreetInt',
]);

// Virginia statewide geocoder, keeping only hits inside `inArea`. A query
// without a state gets ", VA" appended as a second try.
async function geocodeVirginia(query, inArea) {
  const variants = /\bva\b|virginia|\bdc\b|d\.c\./i.test(query)
    ? [query]
    : [query, `${query}, VA`];
  for (const q of variants) {
    let data;
    try {
      const res = await fetch(`${VA_GEOCODER}?${new URLSearchParams({
        SingleLine: q,
        outSR: '4326',
        outFields: 'Loc_name,Addr_type',
        maxLocations: '10',
        f: 'json',
      })}`);
      if (!res.ok) continue;
      data = await res.json();
    } catch {
      continue;
    }
    const ok = (data.candidates || []).filter((c) =>
      c.score >= 90 && VA_ADDR_TYPES.has(c.attributes?.Addr_type) &&
      inArea(c.location.x, c.location.y));
    if (!ok.length) continue;
    ok.sort((a, b) =>
      (b.score - a.score) ||
      ((b.attributes?.Addr_type === 'PointAddress') - (a.attributes?.Addr_type === 'PointAddress')));
    const c = ok[0];
    return { lng: c.location.x, lat: c.location.y, matched: c.address };
  }
  return null;
}

async function censusJson(path, params) {
  try {
    const res = await fetch(`${CENSUS}/${path}?${new URLSearchParams({
      ...params, benchmark: 'Public_AR_Current', format: 'json',
    })}`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// Census fallback for what the Arlington and Virginia geocoders can't place
// (D.C., Maryland, the odd gap): tries the query with Arlington assumed, then
// just Virginia, and keeps only hits inside `inArea`.
async function geocodeCensusNearby(query, inArea) {
  let variants;
  if (/\bva\b|virginia|\bdc\b|d\.c\./i.test(query)) variants = [query];
  else if (query.includes(',')) variants = [query, `${query}, VA`];
  else variants = [`${query}, Arlington, VA`, `${query}, VA`];
  for (const q of variants) {
    const data = await censusJson('locations/onelineaddress', { address: q });
    const m = data?.result?.addressMatches?.[0];
    if (!m) continue;
    const { x, y } = m.coordinates;
    if (!inArea(x, y)) continue;
    return { lng: x, lat: y, matched: m.matchedAddress };
  }
  return null;
}

// Arlington GIS, then Virginia's statewide geocoder, then the Census; null
// unless the hit is inside `inArea` (inLookupArea or inEmbedArea).
// -> { lng, lat, matched, geocoder }
async function geocodeNearby(query, inArea) {
  let geo = null;
  try { geo = await geocodeArlington(query); } catch { /* fall through */ }
  if (geo && inArea(geo.lng, geo.lat)) return { ...geo, geocoder: 'Arlington County GIS' };
  geo = await geocodeVirginia(query, inArea);
  if (geo) return { ...geo, geocoder: 'Virginia statewide geocoder (VGIN)' };
  geo = await geocodeCensusNearby(query, inArea);
  return geo && { ...geo, geocoder: 'U.S. Census geocoder' };
}

const EMBED_BASE = 'https://map.arlnow.com/embed.html';
const MAX_PINS = 20; // embed.js ignores pins past this

// "2100 CLARENDON BLVD, ARLINGTON, VIRGINIA" -> "2100 Clarendon Blvd"
// (same default-label rule as the pin-drop builder page).
function defaultLabel(matched) {
  const street = matched.split(',')[0].trim();
  return street.replace(/\S+/g, (w) => {
    if (/^\d+(?:st|nd|rd|th)$/i.test(w)) return w.toLowerCase(); // "33RD" -> "33rd"
    if (/^\d/.test(w)) return w;
    if (/^(?:N|S|E|W|NE|NW|SE|SW)$/i.test(w)) return w.toUpperCase();
    return w[0].toUpperCase() + w.slice(1).toLowerCase();
  });
}

// MCP result envelopes: a human sentence + a JSON line of structured fields.
function result(sentence, structured) {
  return {
    content: [
      { type: 'text', text: sentence },
      { type: 'text', text: JSON.stringify(structured) },
    ],
  };
}

function refusal(sentence = 'Address not found in the Arlington–Fairfax County area.') {
  return result(sentence, { status: 'not_found' });
}

// Build the envelope for a located point: an Arlington neighborhood, an
// unassigned part of Arlington, or another jurisdiction just outside it.
// `info` may carry { matched, lat, lng, geocoder }; only defined fields are
// echoed.
function located(label, res, info = {}) {
  const d = describe(res);
  if (d.status === 'outside_arlington') return refusal(); // beyond the mapped area

  const geo = {};
  if (info.matched != null) geo.matchedAddress = info.matched;
  if (info.lat != null) geo.lat = info.lat;
  if (info.lng != null) geo.lng = info.lng;
  if (info.geocoder != null) geo.geocoder = info.geocoder;

  // Which jurisdiction, and any county/city line the point sits on.
  const where = {
    jurisdiction: d.jurisdiction,
    jurisdictionBorder: d.jurisdictionBorder,
    jurisdictionBorderPhrase: d.jurisdictionBorderPhrase,
  };
  const matched = info.matched != null && info.geocoder != null
    ? ` (Matched ${info.matched} via ${info.geocoder}.)`
    : '';
  const line = d.jurisdictionBorderPhrase ? ` ${d.jurisdictionBorderPhrase}` : '';

  if (d.status === 'other_jurisdiction') {
    const sentence = `${label} is in ${d.jurisdictionPhrase}, outside Arlington ` +
      `— ARLnow neighborhoods cover Arlington only.${line}${matched}`;
    return result(sentence, {
      status: 'other_jurisdiction', neighborhood: null, onBorder: [], ...where, ...geo,
    });
  }

  if (d.status === 'unassigned') {
    const sentence = `${label} isn't in a mapped neighborhood — the Pentagon, ` +
      `Arlington National Cemetery, Reagan National Airport, parkway land and ` +
      `some parks are unassigned. The nearest neighborhood is ${d.nearest}, ` +
      `about ${d.distanceText} away.${line}`;
    return result(sentence, {
      status: 'unassigned', neighborhood: null, onBorder: [],
      nearest: d.nearest, distanceText: d.distanceText, ...where, ...geo,
    });
  }

  let sentence = `${label} is in ${d.neighborhood}.`;
  if (d.borderPhrase) sentence += ` ${d.borderPhrase}`;
  sentence += line + matched;
  return result(sentence, {
    status: 'in_neighborhood', neighborhood: d.neighborhood,
    onBorder: d.onBorder, borderPhrase: d.borderPhrase, ...where, ...geo,
  });
}

export class NeighborhoodMCP extends McpAgent {
  server = new McpServer(
    { name: 'arlnow-neighborhoods', version: '1.2.0' },
    {
      instructions:
        'Look up which ARLnow Arlington, Virginia neighborhood an address, ' +
        'block, intersection, or coordinate falls in, including any ' +
        'neighborhood it borders. For places outside Arlington it reports ' +
        'the actual jurisdiction instead — the City of Falls Church, the ' +
        'City of Alexandria, Fairfax County, the City of Fairfax, ' +
        'Washington, D.C. — which often differs from the mailing address ' +
        '(most "Falls Church, VA" and many "Alexandria, VA" addresses are in ' +
        'Fairfax County). Lookups cover Arlington, Alexandria, Falls Church, ' +
        'the City of Fairfax and all of Fairfax County (Reston, Tysons, ' +
        'Kingstowne…), plus the edges of the counties around them; anything ' +
        'farther is "not found" with no coordinates. Use list_neighborhoods ' +
        'for canonical spellings. generate_pin_embed turns a list of ' +
        'addresses in or just around Arlington into a ready-to-paste ' +
        'responsive <iframe> pin map for ARLnow articles.',
    },
  );

  async init() {
    this.server.registerTool(
      'lookup_neighborhood',
      {
        description:
          'Given a street address, block, or intersection in Arlington, ' +
          'Alexandria, Falls Church, the City of Fairfax or Fairfax County, ' +
          'Virginia (e.g. "3100 Columbia Pike", "2000 block of N Quincy St", ' +
          '"300 Park Ave, Falls Church", "11900 Market St, Reston"), say ' +
          "where it is. In Arlington: the ARLnow neighborhood it's in plus " +
          'any neighborhood it borders (writers phrase locations as "on the ' +
          'border of X and Y"). Outside Arlington: the actual jurisdiction ' +
          '(`status: "other_jurisdiction"`, `jurisdiction`: "Falls Church", ' +
          '"Alexandria", "Fairfax County", "City of Fairfax", "Washington, ' +
          'D.C.", or a neighboring county near the edge of the region) — the ' +
          'real one, not the mailing-address city — with no neighborhood. ' +
          'Every result includes `jurisdiction`, and ' +
          '`jurisdictionBorderPhrase` when the point sits on a county/city ' +
          'line. Anything outside that region returns "Address not found in ' +
          'the Arlington–Fairfax County area." with no coordinates.',
        inputSchema: {
          query: z.string().describe(
            'A street address, "NNNN block of STREET", or "STREET & STREET". ' +
            'Include the city for places outside Arlington ("100 King St, Alexandria").'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ query }) => {
        const geo = await geocodeNearby(parseBlock(query), inLookupArea);
        if (!geo) return refusal();
        return located(query, locatePoint(geo.lng, geo.lat), {
          matched: geo.matched, lat: geo.lat, lng: geo.lng, geocoder: geo.geocoder,
        });
      },
    );

    this.server.registerTool(
      'lookup_by_coordinates',
      {
        description:
          'Given a latitude/longitude (WGS84) in Arlington, Alexandria, Falls ' +
          'Church, the City of Fairfax or Fairfax County, Virginia, return ' +
          'the ARLnow neighborhood and any bordering neighborhood — or, ' +
          'outside Arlington, the jurisdiction it is in (Falls Church, ' +
          'Alexandria, Fairfax County, City of Fairfax, Washington, D.C.). ' +
          'Returns "Those coordinates are not in the Arlington–Fairfax ' +
          'County area." for points outside that region.',
        inputSchema: {
          lat: z.number().describe('Latitude (WGS84), e.g. 38.8816'),
          lng: z.number().describe('Longitude (WGS84), e.g. -77.1117'),
        },
        annotations: { readOnlyHint: true },
      },
      async ({ lat, lng }) => {
        const res = inLookupArea(lng, lat) ? locatePoint(lng, lat) : { kind: 'outside' };
        if (res.kind === 'outside') {
          return refusal('Those coordinates are not in the Arlington–Fairfax County area.');
        }
        return located(`(${lat.toFixed(5)}, ${lng.toFixed(5)})`, res, { lat, lng });
      },
    );

    this.server.registerTool(
      'generate_pin_embed',
      {
        description:
          'Generate a ready-to-paste, responsive <iframe> embed of a map with ' +
          'pins at one or more addresses, blocks, or intersections in or just ' +
          'around Arlington, Virginia — the same stateless embeds the ' +
          'map.arlnow.com/pin-drop.html builder makes. Pins are geocoded once ' +
          'here and baked into the embed URL; nothing is stored. Pins inside ' +
          'Arlington are captioned with their ARLnow neighborhood; pins just ' +
          'over the county line (Bailey\'s Crossroads, Falls Church, Alexandria, ' +
          'D.C.) are captioned with the jurisdiction instead. Anything farther ' +
          'away is skipped and reported in `failed` with no coordinates. ' +
          `Maximum ${MAX_PINS} pins.`,
        inputSchema: {
          pins: z.array(z.object({
            address: z.string().describe(
              'A street address ("3100 Columbia Pike"), block ("2000 block of N Quincy St"), ' +
              'or intersection ("Columbia Pike & Carlin Springs Rd") in or near Arlington VA. ' +
              'Add a city for out-of-county addresses ("5800 Columbia Pike, Falls Church").'),
            label: z.string().optional().describe(
              'Optional pin label shown on the map; defaults to the matched street address (or the block phrase as given).'),
          })).min(1).max(MAX_PINS)
            .describe(`Pins to place, in display order (1-${MAX_PINS}).`),
          show_labels: z.boolean().optional().default(true).describe(
            'true (default): every pin label is open on load. false: labels appear only when a pin is clicked.'),
          zoom: z.enum(['close', 'medium', 'wide']).optional().default('close').describe(
            'close (default): frame the pins tightly. medium: pins with more surrounding context. wide: always frame the whole county.'),
          height: z.number().int().min(200).max(900).optional().default(420).describe(
            'Embed height in px (200-900, default 420). Width is responsive (100%, max 650px).'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ pins, show_labels, zoom, height }) => {
        const placed = [];
        const failed = [];
        const results = await Promise.all(pins.map(async (pin) => {
          const geo = await geocodeNearby(parseBlock(pin.address), inEmbedArea);
          if (!geo) return { pin, geo: null };
          const d = describe(locatePoint(geo.lng, geo.lat));
          return { pin, geo, d, jurisdiction: d.jurisdiction || 'Outside Arlington' };
        }));
        for (const { pin, geo, d, jurisdiction } of results) {
          if (!geo) {
            failed.push(pin.address);
            continue;
          }
          placed.push({
            lat: +geo.lat.toFixed(5),
            lng: +geo.lng.toFixed(5),
            label: pin.label?.trim() ||
              (/block\s+of/i.test(pin.address) ? pin.address : defaultLabel(geo.matched)),
            neighborhood: d.status === 'in_neighborhood' ? d.neighborhood : null,
            jurisdiction,
          });
        }

        if (!placed.length) {
          return refusal('None of those addresses could be found in or near Arlington.');
        }

        // lat,lng[,label[,sub]] — sub (the jurisdiction) only for out-of-county
        // pins; the embed shows it where the neighborhood would go.
        const pinsParam = placed.map((p) => {
          const sub = p.jurisdiction !== 'Arlington' ? p.jurisdiction : '';
          let s = `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
          if (p.label || sub) s += `,${encodeURIComponent(p.label)}`;
          if (sub) s += `,${encodeURIComponent(sub)}`;
          return s;
        }).join('|');
        const embedUrl = `${EMBED_BASE}?pins=${pinsParam}` +
          (show_labels ? '&labels=1' : '') +
          (zoom !== 'close' ? `&zoom=${zoom}` : '');
        const embedCode =
          `<iframe src="${embedUrl}"\n` +
          `  style="width:100%;max-width:650px;height:${height}px;border:0;display:block"\n` +
          `  loading="lazy" title="Map of Arlington locations"></iframe>`;

        let sentence = `Embed with ${placed.length} pin${placed.length === 1 ? '' : 's'} ` +
          `(${placed.map((p) => p.label).join('; ')}):\n\n${embedCode}`;
        if (failed.length) {
          sentence += `\n\nNot found in or near Arlington (skipped): ${failed.join('; ')}`;
        }
        return result(sentence, { embedUrl, embedCode, pins: placed, failed });
      },
    );

    this.server.registerTool(
      'list_neighborhoods',
      {
        description:
          'List all ARLnow Arlington neighborhood names in their canonical ' +
          'spellings (e.g. "Green Valley", "Hall\'s Hill / High View Park").',
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      async () => {
        const names = neighborhoods.features.map((f) => f.properties.name).sort();
        return result(names.join('\n'), { count: names.length, neighborhoods: names });
      },
    );
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url.pathname === '/mcp') {
      if (env.RATE_LIMITER) {
        const ip = request.headers.get('cf-connecting-ip') || 'anon';
        const { success } = await env.RATE_LIMITER.limit({ key: ip });
        if (!success) return new Response('Rate limit exceeded', { status: 429 });
      }
      return NeighborhoodMCP.serve('/mcp').fetch(request, env, ctx);
    }
    return new Response('Not found', { status: 404 });
  },
};
