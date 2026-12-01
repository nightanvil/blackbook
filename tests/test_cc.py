import json
import re
from pathlib import Path

from blackbook.padparams import BY_TYPE

CC_JS = (Path(__file__).parent.parent / "src" / "blackbook" / "static" / "cc.js").read_text(encoding="utf-8")


def cc_map():
    return json.loads(re.search(r"const CC_MAP = (.*?);\nconst", CC_JS, re.DOTALL).group(1))


def test_cc_keys_are_pad_parameters():
    for kind, params in cc_map().items():
        known = set(BY_TYPE[kind])
        assert set(params) <= known, (kind, set(params) - known)


def test_pad_ccs_are_unique_per_type():
    for kind in ("oneshot", "loop"):
        seen = [c for pads in cc_map()[kind].values() for v in pads.values() for c in v]
        assert len(seen) == len(set(seen)) == 96


def test_mixer_ccs():
    mixer = json.loads(re.search(r"const CC_MIXER = (.*?);\n", CC_JS).group(1))
    assert mixer["trkgain"] == [7] and mixer["trkfx1send"] == [92]
