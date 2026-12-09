"""patch.xml generation in the structure of the factory patches (session version 1)."""

from __future__ import annotations

from xml.sax.saxutils import quoteattr

XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n'

# Pad order of the cells in factory one-shot patches (celldisppos)
ONESHOT_CELL_ORDER = [8, 0, 9, 1, 10, 2, 11, 3, 12, 4, 13, 5, 14, 6, 15, 7]
# Pad order of the cells in loop patches saved by the device: bottom row, then top row
LOOP_CELL_ORDER = [8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7]
LOOP_GROUPS = 8
# Ticks per beat in cliplength
TICKS_PER_BEAT = 960

_SAMTRACK = [
        ("selcellpos", "0"),
        ("celldisppos", "0"),
        ("cellname", "Track 1"),
        ("selseqpos", "0"),
        ("trkgain", "0"),
        ("trkpan", "0"),
        ("trkmute", "0"),
        ("trksolo", "0"),
        ("out3gain", "0"),
        ("fx1send", "0"),
        ("fx2send", "0"),
        ("midiinport", "0"),
        ("midiinchan", "0"),
        ("cc1inport", "0"),
        ("cc1inchan", "0"),
        ("cc2inport", "0"),
        ("midioutport", "0"),
        ("midioutchan", "0"),
        ("padrowoffset", "0"),
]

TRACK_PARAMS = {
    "samtrack": _SAMTRACK,
    "looptrack": [("selcellpos", "8"), *_SAMTRACK[1:]],
    "multisamtrack": [
        ("selcellpos", "0"),
        ("celldisppos", "0"),
        ("cellname", "Track 1"),
        ("selseqpos", "0"),
        ("trkgain", "0"),
        ("trkpan", "0"),
        ("trkmute", "0"),
        ("trksolo", "0"),
        ("out3gain", "0"),
        ("fx1send", "0"),
        ("fx2send", "0"),
        ("outputbus", "0"),
        ("midiinport", "0"),
        ("midiinchan", "0"),
        ("cc1inport", "0"),
        ("cc1inchan", "0"),
        ("cc2inport", "0"),
        ("midioutport", "0"),
        ("midioutchan", "0"),
        ("padrowoffset", "0"),
    ],
    # Shredder patches saved by the device (firmware 1.1); uiPlayMode 1 is the slice grid, uiKeyOffset its first note
    "granslicertrack": [
        ("selcellpos", "0"),
        ("celldisppos", "0"),
        ("cellname", "Track 1"),
        ("selseqpos", "0"),
        ("seqplayenable", "1"),
        ("trkgain", "0"),
        ("trkpan", "0"),
        ("trkmute", "0"),
        ("trksolo", "0"),
        ("trkfx1send", "0"),
        ("trkfx2send", "0"),
        ("midiinport", "0"),
        ("midiinchan", "0"),
        ("cc1inport", "0"),
        ("cc1inchan", "0"),
        ("cc2inport", "0"),
        ("midioutport", "0"),
        ("midioutchan", "0"),
        ("padrowoffset", "0"),
        ("outputbus", "0"),
        ("uiPlayMode", "1"),
        ("uiKeyOffset", "36"),
    ],
}
# Slicer tracks have the track attributes of a Shredder track
TRACK_PARAMS["slicertrack"] = TRACK_PARAMS["granslicertrack"]

SAMINST_PARAMS = [
    ("gaindb", "0"),
    ("pitch", "0"),
    ("panpos", "0"),
    ("cellmode", "0"),
    ("samtrigtype", "0"),
    ("loopmodes", "0"),
    ("reverse", "0"),
    ("envattack", "0"),
    ("envdecay", "0"),
    ("envsus", "1000"),
    ("envrel", "200"),
    ("velamount", "0"),
    ("velscreentrig", "100"),
    ("outputbus", "0"),
    ("polymode", "0"),
    ("chokegrp", "0"),
    ("dualfilcutoff", "0"),
    ("res", "500"),
    ("fx1send", "0"),
    ("fx2send", "0"),
    ("overdrive", "0"),
    ("multisammode", "0"),
    ("interpqual", "0"),
    ("loopfadeamt", "0"),
    ("lfowave", "0"),
    ("lforate", "100"),
    ("lfoamount", "1000"),
    ("lfokeytrig", "0"),
    ("lfobeatsync", "0"),
    ("lforatebeatsync", "0"),
    ("legatomode", "0"),
    ("celldisppos", "0"),
]

# None marks an attribute that is only written when a value is given
LOOPINST_PARAMS = [
    ("gaindb", "0"),
    ("pitch", "0"),
    ("panpos", "0"),
    ("cellmode", "1"),
    ("samtrigtype", "2"),
    ("loopmode", "1"),
    ("reverse", "0"),
    ("envattack", "0"),
    ("envdecay", "0"),
    ("envsus", "1000"),
    ("envrel", "200"),
    ("velamount", "0"),
    ("outputbus", "0"),
    ("polymode", "0"),
    ("chokegrp", "0"),
    ("dualfilcutoff", "0"),
    ("res", "500"),
    ("fx1send", "0"),
    ("fx2send", "0"),
    ("overdrive", "0"),
    ("lfowave", "0"),
    ("lforate", "100"),
    ("lfoamount", "1000"),
    ("lfokeytrig", "0"),
    ("lfobeatsync", "0"),
    ("lforatebeatsync", "0"),
    ("celldisppos", "0"),
    ("quantsize", "3"),
    ("synctype", "5"),
    ("beatcount", "0"),
    ("cliplength", None),
]

# The granslicer cell of a Shredder track, attribute order and defaults as in patches saved by the device.
# gransplaymode 1 is Granular; cellmode is 2 in every Shredder patch.
GRANSLICER_PARAMS = [
    ("gaindb", "0"),
    ("pitch", "0"),
    ("panpos", "0"),
    ("cellmode", "2"),
    ("samtrigtype", "0"),
    ("loopmode", "0"),
    ("envattack", "0"),
    ("envdecay", "0"),
    ("envsus", "1000"),
    ("envrel", "200"),
    ("velamount", "0"),
    ("outputbus", "0"),
    ("polymodeslice", "0"),
    ("chokegrp", "0"),
    ("dualfilcutoff", "0"),
    ("res", "500"),
    ("fx1send", "0"),
    ("fx2send", "0"),
    ("overdrive", "0"),
    ("lfowave", "0"),
    ("lforate", "100"),
    ("lfoamount", "1000"),
    ("lfokeytrig", "0"),
    ("lfobeatsync", "0"),
    ("lforatebeatsync", "0"),
    ("celldisppos", "0"),
    ("actslice", "1"),
    ("slicestepmode", "0"),
    ("slicerquantsize", "13"),
    ("beatcount", "0"),
    ("playthru", "0"),
    ("synctype", "6"),
    ("slicepadstart", "1"),
    ("slicersync", "0"),
    ("slicescroll", "0"),
    ("gransplaymode", "1"),
    ("gransgrainsize", "500"),
    ("gransgraindensity", "500"),
    ("gransgrainjitter", "0"),
    ("gransgrainwindow", "0"),
    ("gransgraindetune", "0"),
    ("gransgrainbeatsync", "0"),
    ("granssyncrate", "0"),
    ("gransspeed", "1000"),
]
MAX_SLICES = 128
# The slicer cell of a Slicer track: the attributes of the granslicer cell without the grain settings, as in
# Slicer patches saved by the device
SLICER_PARAMS = [(k, v) for k, v in GRANSLICER_PARAMS if not k.startswith("grans")]

LOOPGROUP_PARAMS = [
    ("cellname", ""),
    ("lgindex", "0"),
    ("lgmask", "0"),
    ("quantsizeseq", "1"),
]

SAMASST_PARAMS = [
    ("filename", ""),
    ("rootnote", "0"),
    ("keyrangebottom", "0"),
    ("keyrangetop", "0"),
    ("velroot", "0"),
    ("velrangebottom", "0"),
    ("velrangetop", "0"),
    ("samstart", "0"),
    ("samlen", "0"),
    ("loopstart", "0"),
    ("loopend", "0"),
]

_SAMTRACK_SEQ = [
        ("cellname", ""),
        ("notesteplen", "10"),
        ("notestepcount", "16"),
        ("seqstepmode", "1"),
        ("selcellpos", "0"),
        ("seqplayenable", "1"),
        ("quantsizeseq", "0"),
]

NOTESEQ_PARAMS = {
    "granslicertrack": [
        ("cellname", "Seq 1"),
        ("notesteplen", "10"),
        ("notestepcount", "16"),
        ("notestepcountset", "1"),
        ("seqstepmode", "1"),
        ("celldisppos", "0"),
        ("quantsizeseq", "1"),
        ("uiseqknobmode", "2"),
    ],
    "samtrack": _SAMTRACK_SEQ,
    "looptrack": _SAMTRACK_SEQ,
    "multisamtrack": [
        ("cellname", ""),
        ("notesteplen", "10"),
        ("seqstepmode", "1"),
        ("selcellpos", "0"),
        ("seqplayenable", "1"),
        ("quantsizeseq", "0"),
    ],
}


def params(defaults: list[tuple[str, str]], values: dict[str, object] | None = None) -> str:
    values = values or {}
    unknown = set(values) - {k for k, _ in defaults}
    if unknown:
        raise KeyError(f"unknown parameters: {sorted(unknown)}")
    attrs = " ".join(
        f"{k}={quoteattr(str(values.get(k, v)))}" for k, v in defaults if v is not None or values.get(k) is not None
    )
    return f"<params {attrs}/>"


def slices_lines(positions: list[int] | None, indent: str) -> list[str]:
    """The <slices> element of a samasst cell; positions in frames."""
    if not positions:
        return [f"{indent}<slices/>"]
    return [f"{indent}<slices>", *(f'{indent}    <slice pos="{int(p)}"/>' for p in positions), f"{indent}</slices>"]


def samasst_cell(
    values: dict[str, object], indent: str = "            ", slices: list[int] | None = None
) -> list[str]:
    return [
        f'{indent}<cell type="samasst">',
        f"{indent}    {params(SAMASST_PARAMS, values)}",
        *slices_lines(slices, indent + "    "),
        f"{indent}</cell>",
    ]


def granslicer_cell(values: dict[str, object], indent: str = "            ") -> list[str]:
    return [
        f'{indent}<cell type="granslicer">',
        f"{indent}    {params(GRANSLICER_PARAMS, values)}",
        f"{indent}</cell>",
    ]


def slicer_cell(values: dict[str, object], indent: str = "            ") -> list[str]:
    return [
        f'{indent}<cell type="slicer">',
        f"{indent}    {params(SLICER_PARAMS, values)}",
        f"{indent}</cell>",
    ]


def saminst_cell(values: dict[str, object], indent: str = "            ") -> list[str]:
    return [
        f'{indent}<cell type="saminst">',
        f"{indent}    {params(SAMINST_PARAMS, values)}",
        f"{indent}</cell>",
    ]


def loopinst_cell(values: dict[str, object], indent: str = "            ") -> list[str]:
    return [
        f'{indent}<cell type="loopinst">',
        f"{indent}    {params(LOOPINST_PARAMS, values)}",
        f"{indent}</cell>",
    ]


def loopgroup_cell(values: dict[str, object], indent: str = "            ") -> list[str]:
    return [
        f'{indent}<cell type="loopgroup">',
        f"{indent}    {params(LOOPGROUP_PARAMS, values)}",
        f"{indent}</cell>",
    ]


def noteseq_cell(track_type: str, indent: str = "            ") -> list[str]:
    return [
        f'{indent}<cell type="noteseq">',
        f"{indent}    {params(NOTESEQ_PARAMS[track_type])}",
        f"{indent}    <sequence/>",
        f"{indent}</cell>",
    ]


def document(
    track_type: str, track_values: dict[str, object], cells: list[str], after: list[str] | None = None
) -> str:
    lines = [
        "<document>",
        '    <session version="1">',
        f'        <track type="{track_type}">',
        f"            {params(TRACK_PARAMS[track_type], track_values)}",
        *cells,
        *noteseq_cell(track_type),
        *(after or []),
        "        </track>",
        "    </session>",
        "</document>",
    ]
    return XML_HEADER + "\n".join(lines) + "\n"


def oneshot_patch(track_values: dict[str, object], pads: dict[int, tuple[dict, dict]]) -> str:
    """pads maps celldisppos to (saminst values, samasst values).

    Only pads with a sample get cells, as the device saves a patch: an empty cell would become the bare patch
    folder when the device loads the patch into a project, and Pack on the device stops there.
    """
    cells: list[str] = []
    for slot in ONESHOT_CELL_ORDER:
        if slot not in pads or not pads[slot][1].get("filename"):
            continue
        inst, asst = pads[slot]
        cells += saminst_cell({**inst, "celldisppos": slot})
        cells += samasst_cell(asst)
    return document("samtrack", track_values, cells)


def multisample_patch(track_values: dict[str, object], inst: dict[str, object], zones: list[dict]) -> str:
    cells = saminst_cell({"samtrigtype": 1, "multisammode": 1, **inst, "celldisppos": 0})
    for zone in zones:
        cells += samasst_cell(zone)
    return document("multisamtrack", track_values, cells)


def loop_patch(track_values: dict[str, object], pads: dict[int, tuple[dict, dict]], groups: list[dict]) -> str:
    """pads maps celldisppos to (loopinst values, samasst values), groups holds the loop group values.

    Only pads with a sample get cells, as in oneshot_patch.
    """
    cells: list[str] = []
    for slot in LOOP_CELL_ORDER:
        if slot not in pads or not pads[slot][1].get("filename"):
            continue
        inst, asst = pads[slot]
        cells += loopinst_cell({**inst, "celldisppos": slot})
        cells += samasst_cell(asst)
    after: list[str] = []
    for group in groups:
        after += loopgroup_cell(group)
    return document("looptrack", track_values, cells, after)


def shredder_patch(
    track_values: dict[str, object], inst: dict[str, object], asset: dict, slices: list[int], slicer: bool = False
) -> str:
    """Shredder or Slicer patch in the cell order the device saves: sequence, granslicer or slicer cell, then the
    WAV with its slices."""
    indent = "            "
    track_type = "slicertrack" if slicer else "granslicertrack"
    cell = slicer_cell if slicer else granslicer_cell
    lines = [
        "<document>",
        '    <session version="1">',
        f'        <track type="{track_type}">',
        f"{indent}{params(TRACK_PARAMS[track_type], track_values)}",
        *noteseq_cell(track_type, indent),
        *cell({**inst, "celldisppos": 0}, indent),
        *samasst_cell(asset, indent, slices),
        "        </track>",
        "    </session>",
        "</document>",
    ]
    return XML_HEADER + "\n".join(lines) + "\n"


NOTESEQ_PARAMS["slicertrack"] = NOTESEQ_PARAMS["granslicertrack"]
