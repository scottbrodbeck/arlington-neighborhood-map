# Generating ARLnow pin-map embeds

The **arlnow-neighborhoods** MCP connector
(`https://arlnow-neighborhoods-mcp.local-news-now-group.workers.dev/mcp`)
has a `generate_pin_embed` tool that turns a list of Arlington, VA addresses
into a ready-to-paste, responsive `<iframe>` map embed for ARLnow articles.

## When to use it

Whenever a story references one or more specific Arlington locations and a
small locator map would help — a crash site, a new restaurant, a list of
affected blocks. Give the tool the addresses; paste the returned iframe into
the article HTML as-is.

## Input

```json
{
  "pins": [
    { "address": "3100 Columbia Pike", "label": "Crash site" },
    { "address": "2000 block of N Quincy St" }
  ],
  "show_labels": true,
  "zoom": "close",
  "height": 420
}
```

- **pins** (required, 1–20): each needs an `address` — a street address
  (`"3100 Columbia Pike"`), a block (`"2000 block of N Quincy St"`), or an
  intersection (`"Columbia Pike & Carlin Springs Rd"`). For addresses just
  outside Arlington, include the city (`"5800 Columbia Pike, Falls Church"`,
  `"100 King St, Alexandria"`) so the right one is found. `label` is
  optional; it's the text shown on the map pin. Default label is the matched
  street address (or the block phrase as written). Keep labels short — a few
  words.
- **show_labels** (default `true`): `true` opens every pin's label on load;
  `false` shows labels only when a reader clicks a pin. Turn off when many
  pins are close together and open labels would overlap.
- **zoom** (default `"close"`): `"close"` frames the pins tightly,
  `"medium"` backs off for more context, `"wide"` always shows the whole
  county. Use `"wide"` when county-wide context matters ("all five sites"),
  `"close"` for a single location.
- **height** (default `420`): embed height in px, 200–900. Width is always
  responsive (100% of the article column, max 650px) — don't change that.

## Output

The reply contains the iframe snippet ready to paste, plus a JSON line with:
`embedUrl`, `embedCode`, `pins` (each with `lat`, `lng`, `label`, its ARLnow
`neighborhood` — `null` for out-of-county pins — and `jurisdiction`:
`"Arlington"`, `"Fairfax County"`, `"Falls Church"`, `"Alexandria"`,
`"Washington, D.C."`, etc.), and `failed` (addresses that couldn't be found
in or near Arlington and were skipped).

On the map, in-county pins are captioned with their neighborhood; pins just
over the line are captioned with the jurisdiction instead.

If an address lands in `failed`, tell the user rather than silently dropping
it — it usually means a typo or a location too far from Arlington.

## Rules and limits

- **Arlington and its immediate surroundings only.** Pins can sit anywhere
  the embed map can show — Arlington plus a few miles around it (Falls
  Church, Bailey's Crossroads, Seven Corners, Alexandria, downtown D.C.).
  Anything farther is skipped and listed in `failed`; the tool never returns
  coordinates for it.
- **Max 20 pins** per embed.
- **Embeds are stateless and immutable.** All pin data lives in the URL;
  nothing is stored. To change pins after publishing, generate a new embed
  and replace the iframe in the article.
- The same connector also offers `lookup_neighborhood` /
  `lookup_by_coordinates` and `list_neighborhoods` (canonical spellings) —
  use those for phrasing (see below), and `generate_pin_embed` for the map
  itself.

## Checking where an address is

`lookup_neighborhood` takes an address, block or intersection and says where
it is:

- **In Arlington:** the ARLnow neighborhood, plus "On the border of the X and
  Y neighborhoods." when it sits near a neighborhood line.
- **Outside Arlington:** `status: "other_jurisdiction"` and the
  jurisdiction — "the City of Falls Church", "the City of Alexandria",
  "Fairfax County", "the City of Fairfax", "Washington, D.C." There are no
  neighborhoods outside Arlington.
- **Near a county or city line:** `jurisdictionBorderPhrase`, e.g. "On the
  border of Arlington and Falls Church."

Every result has a `jurisdiction` field. Trust it over the mailing address:
most "Falls Church, VA" addresses and many "Alexandria, VA" ones (Kingstowne,
Route 1) are actually in Fairfax County, and the tool reports the real
jurisdiction. Include the city when asking about a place outside Arlington
(`"300 Park Ave, Falls Church"`, `"11900 Market St, Reston"`).

**Coverage:** lookups work across Arlington, Alexandria, Falls Church, the
City of Fairfax and all of Fairfax County (Reston, Herndon, Tysons, Vienna,
Centreville, Kingstowne, Mount Vernon…). Addresses near the edge of that
region that fall in a neighboring county (Loudoun, Prince William,
Montgomery, Prince George's) or in D.C. are named too. Anything farther —
Leesburg, Richmond — returns "Address not found in the Arlington–Fairfax
County area." This is wider than the pin-map tool, which only places pins in
the few miles around Arlington.

Virginia addresses are matched to building locations by the state's official
geocoder; D.C. and Maryland addresses fall back to a less precise one, so
treat one right on a boundary street as "on the line". A `not_found` for an
address inside the region usually means a typo, a missing city, or an address
too new to be in the state's records.

## Example exchange

> **User:** Make a map for the story: fires at 4600 Fairfax Dr and the
> 800 block of S Walter Reed Dr.
>
> **Call:** `generate_pin_embed` with
> `{"pins":[{"address":"4600 Fairfax Dr"},{"address":"800 block of S Walter Reed Dr"}]}`
>
> **Then:** paste the returned `<iframe … >` snippet into the article and
> mention each pin's neighborhood (from the JSON) in the copy.
