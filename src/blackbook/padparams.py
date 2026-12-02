"""Per-pad parameters of one-shot, loop, Shredder, multisample and Slicer patches: XML name, range and display.

XML values are integers. Numeric parameters are shown as xml / scale in the given unit. Ranges follow
the device manual (blackbox 2 firmware 1.1, one-shot, loop and shredder track). Choice values follow the order
in the manual. The encodings were confirmed with probe patches saved on the device (one-shot and loop) and with
probe tracks played on the device (Shredder grains). A Shredder track has one granslicer cell, edited as one pad.
A multisample track has one saminst cell for all zones, edited as one pad as well, and so has a Slicer track
with its slicer cell.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field

from .templates import GRANSLICER_PARAMS, LOOPINST_PARAMS, SAMINST_PARAMS
from .templates import SLICER_PARAMS as SLICER_CELL

LFO_SHAPES = ["Rev Saw", "Saw", "Triangle", "Pos Tri", "Sine", "Pos Sine", "Square", "Pos Square", "Random"]
LOOP_QUANT_SIZES = ["8 bars", "4 bars", "2 bars", "1 bar", "1/2", "1/4", "1/8", "1/16", "None"]
LOOP_SYNC_TYPES = ["Slice", "1 bar", "1/2", "1/4", "1/8", "1/16", "None"]
LFO_SYNC_RATES = [
    "8 bars", "4 bars", "2 bars", "1 bar", "1/2", "1/2T", "1/4", "1/4T",
    "1/8", "1/8T", "1/16", "1/16T", "1/32", "1/32T", "1/64",
]


@dataclass
class Param:
    key: str
    label: str
    group: str
    kind: str  # number, choice, toggle
    min: float = 0
    max: float = 100
    scale: float = 10
    step: float = 0.1
    unit: str = "%"
    options: list[str] = field(default_factory=list)
    # Shown only when another parameter has a given XML value: (key, value)
    when: tuple[str, int] | None = None
    # Box inside the tab that holds the control, empty for none
    section: str = ""
    # Tooltip of the control, for behaviour of the device that is not obvious
    hint: str = ""

    def xml_range(self) -> tuple[int, int]:
        if self.kind == "toggle":
            return 0, 1
        if self.kind == "choice":
            return 0, len(self.options) - 1
        return round(self.min * self.scale), round(self.max * self.scale)


SOUND = [
    Param("gaindb", "Level", "Sound", "number", -96, 12, 1000, 0.1, "dB", section="Voice"),
    Param("pitch", "Pitch", "Sound", "number", -24, 24, 1000, 0.01, "st", section="Voice"),
    Param("dualfilcutoff", "Filter", "Sound", "number", -100, 100, section="Filter & Drive"),
    Param("res", "Res", "Sound", "number", section="Filter & Drive"),
    Param("panpos", "Pan", "Sound", "number", -100, 100, unit="% L/R", section="Voice"),
    Param("overdrive", "Overdrive", "Sound", "number", section="Filter & Drive"),
    Param("fx1send", "Delay", "Sound", "number", section="Sends"),
    Param("fx2send", "Reverb", "Sound", "number", section="Sends"),
]

LAUNCH = Param("samtrigtype", "Launch", "Setup", "choice", options=["Trigger", "Gate", "Toggle"])
POLY = Param(
    "polymode", "Poly", "Setup", "choice",
    options=["Mono", "Poly 2", "Poly 4", "Poly 6", "Poly 8", "Poly X"],
)

ENV_LFO = [
    Param("envattack", "Attack", "Env/LFO", "number", section="Envelope"),
    Param("envdecay", "Decay", "Env/LFO", "number", section="Envelope"),
    Param("envsus", "Sustain", "Env/LFO", "number", section="Envelope"),
    Param("envrel", "Release", "Env/LFO", "number", section="Envelope"),
    Param("velamount", "Velocity", "Env/LFO", "number", section="Envelope"),
    Param("lfowave", "Shape", "Env/LFO", "choice", options=LFO_SHAPES, section="LFO"),
    Param("lforate", "Rate", "Env/LFO", "number", when=("lfobeatsync", 0), section="LFO"),
    Param(
        "lforatebeatsync", "Rate", "Env/LFO", "choice",
        options=LFO_SYNC_RATES, when=("lfobeatsync", 1), section="LFO",
    ),
    Param("lfoamount", "Depth", "Env/LFO", "number", section="LFO"),
    Param("lfobeatsync", "Beat Sync", "Env/LFO", "toggle", section="LFO"),
    Param("lfokeytrig", "Restart", "Env/LFO", "toggle", section="LFO"),
]

PARAMS: list[Param] = [
    *SOUND,
    Param("reverse", "Reverse", "Setup", "toggle"),
    Param("loopmodes", "Loop", "Setup", "choice", options=["None", "Forward", "Bidirect"]),
    Param(
        "loopfadeamt", "Fade", "Setup", "number",
        hint="On a one-shot pad the loop covers the whole file. The device stores Fade, but no blend is heard, "
        "also at 100 %: there is nothing before the start of the file to blend from.",
    ),
    LAUNCH,
    POLY,
    Param("chokegrp", "Choke Grp", "Setup", "choice", options=["None", "A", "B", "C", "D"]),
    Param("interpqual", "Interp", "Setup", "choice", options=["Normal", "HighQ"]),
    *ENV_LFO,
]

# Beat # 0 is Auto: the device detects the length itself. Loop pads in firmware 1.1 have no Poly, the device
# saves polymode="0" whatever the file says.
LOOP_PARAMS: list[Param] = [
    *SOUND,
    LAUNCH,
    Param("loopmode", "Loop", "Setup", "toggle"),
    Param("quantsize", "Quant Size", "Setup", "choice", options=LOOP_QUANT_SIZES),
    Param("synctype", "Sync", "Setup", "choice", options=LOOP_SYNC_TYPES),
    Param("beatcount", "Beat #", "Setup", "number", 0, 512, 1, 1, "0 = Auto"),
    *ENV_LFO,
]

# Shredder: the Grain view of the device has two rows, Main and Effects. Beat Sync and Sync Rate are not on the
# device's screens; the device plays them (measured), Sync Rate then sets the grain interval instead of Density.
# Play Thru and Scroll sit on the WAV view.
# The Sound pages of a Shredder have no Delay and Reverb; it reaches the master effects through the track sends
# of the mixer only. fx1send and fx2send stay in the file as the device writes them.
SHREDDER_PARAMS: list[Param] = [
    *(p for p in SOUND if p.section != "Sends"),
    Param("polymodeslice", "Poly", "Sound", "choice", options=["Mono", "Poly 2"], section="Voice"),
    Param("gransgrainsize", "Grain Size", "Grain", "number", section="Main"),
    Param("gransgraindensity", "Density", "Grain", "number", when=("gransgrainbeatsync", 0), section="Main"),
    Param(
        "granssyncrate", "Sync Rate", "Grain", "choice",
        options=LFO_SYNC_RATES, when=("gransgrainbeatsync", 1), section="Main",
    ),
    Param("gransgrainjitter", "Jitter", "Grain", "number", section="Main"),
    Param("gransspeed", "Speed", "Grain", "number", 0, 200, section="Main"),
    Param("gransgrainbeatsync", "Beat Sync", "Grain", "toggle", section="Main"),
    Param("gransgraindetune", "Detune", "Grain", "number", section="Effects"),
    Param("gransgrainwindow", "Window", "Grain", "number", section="Effects"),
    Param("samtrigtype", "Launch", "Grain", "choice", options=["Trigger", "Gate", "Toggle"], section="Effects"),
    *ENV_LFO,
    Param("playthru", "Play Thru", "WAV", "toggle"),
    Param("slicescroll", "Scroll", "WAV", "toggle"),
]

# Multisample: one saminst cell for every zone. The Effects page of the device holds Poly instead of the sends,
# so a multisample has no Delay and Reverb of its own. Setup as on the device: Reverse, Loop, Fade, Launch, Interp.
MULTISAMPLE_PARAMS: list[Param] = [
    *(p for p in SOUND if p.section != "Sends"),
    Param("polymode", "Poly", "Sound", "choice", options=POLY.options, section="Voice"),
    Param("reverse", "Reverse", "Setup", "toggle"),
    Param("loopmodes", "Loop", "Setup", "choice", options=["None", "Forward", "Bidirect"]),
    Param("loopfadeamt", "Fade", "Setup", "number"),
    LAUNCH,
    Param("interpqual", "Interp", "Setup", "choice", options=["Normal", "HighQ"]),
    *ENV_LFO,
]

SLICER_QUANT_SIZES = [
    "2 bars", "1 bar", "1/2", "1/2T", "1/4", "1/4T", "1/8", "1/8T", "1/16", "1/16T", "1/32", "1/32T", "1/64", "None",
]

# Slicer: the pages of the device. Sound has Poly and Beat # where other pad types have the sends; Setup holds Quant,
# Seq, Act Slice, Launch, Loop and Sync; Play Thru and Scroll sit on the WAV view. Act Slice 0 occurs in older
# factory patches, the device shows 1 to 128.
SLICER_PARAMS: list[Param] = [
    *(p for p in SOUND if p.section != "Sends"),
    Param("polymodeslice", "Poly", "Sound", "choice", options=["Mono", "Poly 2"], section="Voice"),
    Param("beatcount", "Beat #", "Sound", "number", 0, 512, 1, 1, "0 = Auto", section="Tempo"),
    Param("slicerquantsize", "Quant", "Setup", "choice", options=SLICER_QUANT_SIZES),
    Param("slicestepmode", "Seq", "Setup", "choice", options=["None", "Forward", "Backwards", "Random", "Stagger"]),
    Param("actslice", "Act Slice", "Setup", "number", 0, 128, 1, 1, ""),
    Param("samtrigtype", "Launch", "Setup", "choice", options=["Trigger", "Gate", "Toggle"]),
    Param("loopmode", "Loop", "Setup", "toggle"),
    Param("slicersync", "Sync", "Setup", "toggle"),
    *ENV_LFO,
    Param("playthru", "Play Thru", "WAV", "toggle"),
    Param("slicescroll", "Scroll", "WAV", "toggle"),
]

TABLES = {
    "oneshot": PARAMS,
    "loop": LOOP_PARAMS,
    "shredder": SHREDDER_PARAMS,
    "multisample": MULTISAMPLE_PARAMS,
    "slicer": SLICER_PARAMS,
}
BY_TYPE = {kind: {p.key: p for p in table} for kind, table in TABLES.items()}
BY_KEY = BY_TYPE["oneshot"]
DEFAULTS_BY_TYPE = {
    "oneshot": {key: int(value) for key, value in SAMINST_PARAMS if key in BY_TYPE["oneshot"]},
    "loop": {key: int(value) for key, value in LOOPINST_PARAMS if key in BY_TYPE["loop"]},
    "shredder": {key: int(value) for key, value in GRANSLICER_PARAMS if key in BY_TYPE["shredder"]},
    # A new multisample plays its notes with Gate, as the factory multisamples do
    "multisample": {key: int(value) for key, value in SAMINST_PARAMS if key in BY_TYPE["multisample"]} | {"samtrigtype": 1},
    "slicer": {key: int(value) for key, value in SLICER_CELL if key in BY_TYPE["slicer"]},
}
DEFAULTS = DEFAULTS_BY_TYPE["oneshot"]


def describe(kind: str = "oneshot") -> list[dict]:
    """Parameter table for the frontend, with the XML default of a new pad."""
    defaults = DEFAULTS_BY_TYPE[kind]
    return [asdict(p) | {"default": defaults.get(p.key, 0)} for p in TABLES[kind]]


def validate(values: dict[str, int], label: str, kind: str = "oneshot") -> list[str]:
    errors = []
    known = BY_TYPE[kind]
    for key, value in values.items():
        param = known.get(key)
        if param is None:
            errors.append(f"{label}: unknown parameter {key}")
            continue
        low, high = param.xml_range()
        if not low <= value <= high:
            errors.append(f"{label}: {param.label} out of range ({value}, allowed {low} to {high})")
    return errors


def read(attrs: dict[str, str], kind: str = "oneshot") -> dict[str, int]:
    """Known parameters of a saminst, loopinst, granslicer or slicer cell; values that are not integers are left out."""
    result = {}
    for key in BY_TYPE[kind]:
        try:
            result[key] = int(attrs[key])
        except (KeyError, ValueError):
            continue
    return result
